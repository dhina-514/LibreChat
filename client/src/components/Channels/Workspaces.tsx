import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { MutationKeys, QueryKeys, dataService } from 'librechat-data-provider';
import { Alert, Button, OGDialog, OGDialogTemplate, SlackIcon, Spinner } from '@librechat/client';
import { watchOAuthSettlements } from '~/data-provider/PullRequest/signIn';
import { useSlackWorkspaces } from './useSlackWorkspaces';
import { channelErrorLabel } from '~/utils/channelErrors';
import { useAuthContext, useLocalize } from '~/hooks';
import { ErrorCard } from '~/components/ui';
import Manage from './slack/Manage';

type ConnectionAttempt = {
  workspaceId?: string;
  appId?: string;
  popup: Window | null;
  retryPopup?: Window;
  flowId?: string;
  cancelling: boolean;
};

/** Org installations and personal identity links deliberately have separate ownership. */
export default function Workspaces() {
  const { user } = useAuthContext();
  if (!user) return null;
  const principalKey = JSON.stringify([user.tenantId ?? '_', user.id]);
  return <OwnedWorkspaces key={principalKey} principalKey={principalKey} />;
}

function OwnedWorkspaces({ principalKey }: { principalKey: string }) {
  const localize = useLocalize();
  const id = useId();
  const client = useQueryClient();
  const [connection, setConnection] = useState<'pending' | 'failed' | 'cancelling' | null>(null);
  const [open, setOpen] = useState(false);
  const manageRef = useRef<HTMLButtonElement | null>(null);
  const attempt = useRef<ConnectionAttempt | null>(null);
  const popupBlocked = useRef(false);
  const connectionTrigger = useRef<HTMLElement | null>(null);
  const deadline = useRef<ReturnType<typeof setTimeout>>();
  const mounted = useRef(true);
  const refresh = useCallback(
    () =>
      Promise.all([
        client.invalidateQueries([QueryKeys.slackWorkspaces, principalKey]),
        client.invalidateQueries([QueryKeys.slackApps, principalKey]),
        client.invalidateQueries([QueryKeys.agentChannels]),
      ]),
    [client, principalKey],
  );
  const status = useSlackWorkspaces(principalKey);
  const connect = useMutation({
    mutationKey: [MutationKeys.slackWorkspaces, principalKey, 'connect'],
    mutationFn: (input: { workspaceId?: string; appId?: string }) =>
      dataService.connectSlackWorkspace(input.workspaceId, input.appId),
  });
  const cancel = useMutation({
    mutationKey: [MutationKeys.slackWorkspaces, principalKey, 'cancel'],
    mutationFn: (flowId: string) => dataService.cancelSlackWorkspaceInstall(flowId),
  });

  const finish = () => {
    clearTimeout(deadline.current);
    attempt.current?.popup?.close();
    attempt.current?.retryPopup?.close();
    attempt.current = null;
    setConnection(null);
  };

  const retireAttempt = async (current: ConnectionAttempt) => {
    current.cancelling = true;
    current.popup?.close();
    clearTimeout(deadline.current);
    setConnection('cancelling');
    if (!current.flowId) return false;
    try {
      await cancel.mutateAsync(current.flowId);
      if (!mounted.current || attempt.current !== current) return false;
      current.flowId = undefined;
      return true;
    } catch {
      if (mounted.current && attempt.current === current) {
        current.cancelling = false;
        setConnection('failed');
      }
      return false;
    }
  };

  const failAttempt = async (current: ConnectionAttempt) => {
    await retireAttempt(current);
    if (mounted.current && attempt.current === current) {
      current.cancelling = false;
      setConnection('failed');
    }
  };

  useEffect(() => {
    mounted.current = true;
    const stopSettlements = watchOAuthSettlements((data) => {
      const current = attempt.current;
      if (!current?.flowId || data.flowId !== current.flowId) return;
      clearTimeout(deadline.current);
      current.flowId = undefined;
      current.popup?.close();
      if (data.outcome === 'failed') setConnection('failed');
      else {
        attempt.current = null;
        setConnection(null);
      }
      void client.cancelQueries([QueryKeys.slackWorkspaces, principalKey]).then(() => refresh());
    });
    return () => {
      mounted.current = false;
      clearTimeout(deadline.current);
      stopSettlements();
      const current = attempt.current;
      attempt.current = null;
      current?.popup?.close();
      current?.retryPopup?.close();
      if (current?.flowId)
        void dataService.cancelSlackWorkspaceInstall(current.flowId).catch(() => {});
    };
  }, [client, principalKey, refresh]);

  const start = (workspaceId?: string, appId?: string, retry = false, retryPopup?: Window) => {
    if (!retry) connectionTrigger.current = document.activeElement as HTMLElement | null;
    connect.reset();
    cancel.reset();
    setConnection('pending');
    const current: ConnectionAttempt = {
      workspaceId,
      appId,
      popup: retryPopup ?? window.open('', '_blank'),
      cancelling: false,
    };
    attempt.current = current;
    popupBlocked.current = !current.popup;
    if (!current.popup) {
      setConnection('failed');
      return;
    }
    current.popup.opener = null;
    connect.mutateAsync({ workspaceId, appId }).then(
      async (result) => {
        if (!mounted.current || attempt.current !== current) {
          current.popup?.close();
          void dataService.cancelSlackWorkspaceInstall(result.flowId).catch(() => {});
          return;
        }
        current.flowId = result.flowId;
        if (current.cancelling) {
          if (await retireAttempt(current)) {
            finish();
            void refresh();
          }
          return;
        }
        let destination: URL | undefined;
        try {
          destination = new URL(result.url);
        } catch {
          // Treat malformed and foreign destinations as failed attempts.
        }
        if (
          current.popup?.closed ||
          destination?.origin !== 'https://slack.com' ||
          destination?.pathname !== '/oauth/v2/authorize'
        ) {
          void failAttempt(current);
          return;
        }
        deadline.current = setTimeout(() => {
          if (attempt.current !== current) return;
          void failAttempt(current);
          void refresh();
        }, result.expiresInSeconds * 1000);
        // Do not poll popup.closed after navigating cross-origin: COOP same-origin severs the handle while OAuth is still open.
        if (current.popup) current.popup.location.href = result.url;
      },
      () => {
        current.popup?.close();
        if (!mounted.current || attempt.current !== current) return;
        if (current.cancelling) finish();
        else setConnection('failed');
      },
    );
  };

  const dismissConnection = async () => {
    const current = attempt.current;
    if (!current || connection === 'cancelling') return;
    if (!current.flowId && !connect.isLoading) finish();
    else if (await retireAttempt(current)) {
      finish();
      void refresh();
    }
  };

  const retryConnection = async () => {
    const current = attempt.current;
    if (!current || connection !== 'failed') return;
    // Open during the click so server retirement cannot consume browser user activation.
    const popup = window.open('', '_blank');
    if (!popup) return;
    popup.opener = null;
    current.retryPopup = popup;
    if (current.flowId && !(await retireAttempt(current))) {
      popup.close();
      current.retryPopup = undefined;
      return;
    }
    if (!mounted.current || attempt.current !== current) {
      popup.close();
      return;
    }
    current.retryPopup = undefined;
    start(current.workspaceId, current.appId, true, popup);
  };

  const first = status.data?.pages[0];
  const workspaces = status.data?.pages.flatMap((page) => page.workspaces) ?? [];
  if (first && !first.configured && workspaces.length === 0) return null;
  const busy = connection !== null || connect.isLoading || cancel.isLoading;
  const count = new Set(
    workspaces
      .filter((workspace) => workspace.status === 'active')
      .map((workspace) => workspace.teamId),
  ).size;
  let description = localize('com_ui_loading');
  if (first) description = localize('com_ui_slack_row_description');
  if (count > 0)
    description = localize(
      status.hasNextPage ? 'com_ui_slack_connected_partial' : 'com_ui_slack_connected_count',
      { count },
    );
  return (
    <section aria-labelledby={`${id}-title`}>
      <div className="flex items-center gap-3">
        <span
          className="border-border-light bg-surface-secondary text-text-primary flex size-10 shrink-0 items-center justify-center rounded-lg border"
          aria-hidden="true"
        >
          <SlackIcon className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 id={`${id}-title`} className="text-text-primary text-sm font-medium">
            {localize('com_ui_slack_workspaces_title')}
          </h3>
          <p className="text-text-secondary mt-0.5 text-xs">{description}</p>
        </div>
        <Button
          ref={manageRef}
          variant="outline"
          disabled={status.isLoading}
          onClick={() => setOpen(true)}
        >
          {localize(count > 0 || !first?.configured ? 'com_ui_manage' : 'com_ui_slack_setup')}
        </Button>
      </div>
      {status.isError && (
        <ErrorCard
          message={localize('com_ui_slack_workspaces_error')}
          action={{ label: localize('com_ui_retry'), onClick: () => void status.refetch() }}
        />
      )}
      <Manage
        open={open}
        onOpenChange={setOpen}
        triggerRef={manageRef}
        principalKey={principalKey}
        busy={busy}
        onInstall={(workspaceId, appId) => start(workspaceId, appId)}
      />
      <OGDialog open={connection !== null} onOpenChange={() => {}} triggerRef={connectionTrigger}>
        <OGDialogTemplate
          className="max-w-md"
          title={localize(
            connection === 'failed' ? 'com_ui_slack_connection_failed' : 'com_ui_slack_connecting',
          )}
          showCloseButton={false}
          showCancelButton={false}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (connectionTrigger.current?.isConnected) connectionTrigger.current.focus();
            else manageRef.current?.focus();
          }}
          main={
            connection === 'failed' ? (
              <Alert variant="error">
                {localize(
                  popupBlocked.current
                    ? 'com_ui_slack_popup_blocked'
                    : channelErrorLabel(
                        cancel.error ?? connect.error,
                        'com_ui_slack_workspaces_error',
                      ),
                )}
              </Alert>
            ) : (
              <div role="status" className="text-text-secondary flex items-center gap-3 text-sm">
                <Spinner className="size-5 shrink-0" aria-hidden="true" />
                <p>
                  {localize(
                    connection === 'cancelling'
                      ? 'com_ui_slack_connection_cancelling'
                      : 'com_ui_slack_workspaces_waiting',
                  )}
                </p>
              </div>
            )
          }
          selection={
            <>
              <Button
                variant="outline"
                disabled={connection === 'cancelling'}
                onClick={() => void dismissConnection()}
              >
                {localize('com_ui_cancel')}
              </Button>
              {connection === 'failed' && (
                <Button onClick={() => void retryConnection()}>{localize('com_ui_retry')}</Button>
              )}
            </>
          }
        />
      </OGDialog>
    </section>
  );
}
