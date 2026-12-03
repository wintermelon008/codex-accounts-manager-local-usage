import { useEffect, useRef } from "preact/hooks";
import type {
  DashboardActionName,
  DashboardSettingKey,
  DashboardSettingValue,
  DashboardSettings
} from "../../src/domain/dashboard/types";
import { BLOCKING_GLOBAL_ACTIONS, createActionRequestId, getActionTimeoutMs, postMessageToHost } from "./host";
import type { AppDispatch, SendAction } from "./hookTypes";
import { isRetryableDashboardAction, type AppState } from "./state";

export function useDashboardActions(state: AppState, dispatch: AppDispatch) {
  const actionTimeoutsRef = useRef<Map<string, number>>(new Map());
  const accounts = state.snapshot?.accounts;
  const now = state.now;
  useEffect(() => {
    let nextTick = now + 30_000;
    for (const account of accounts ?? []) {
      for (const source of account.tokenUsageSources ?? []) {
        const expiry = source.refreshExpiresAt;
        if (source.refreshStatus === "pending" && expiry !== undefined && expiry > now) {
          nextTick = Math.min(nextTick, expiry);
        }
      }
    }
    const timer = window.setTimeout(() => {
      dispatch({ type: "tick", now: Date.now() });
    }, Math.max(0, nextTick - Date.now()));
    return () => window.clearTimeout(timer);
  }, [accounts, dispatch, now]);

  useEffect(() => {
    const activeRequestIds = new Set(state.pendingActions.map((request) => request.requestId));

    state.pendingActions.forEach((request) => {
      if (actionTimeoutsRef.current.has(request.requestId)) {
        return;
      }

      const timeoutId = window.setTimeout(() => {
        dispatch({ type: "resolve-action", requestId: request.requestId });
      }, getActionTimeoutMs(request.action));

      actionTimeoutsRef.current.set(request.requestId, timeoutId);
    });

    actionTimeoutsRef.current.forEach((timeoutId, requestId) => {
      if (activeRequestIds.has(requestId)) {
        return;
      }

      window.clearTimeout(timeoutId);
      actionTimeoutsRef.current.delete(requestId);
    });
  }, [dispatch, state.pendingActions]);

  useEffect(() => {
    return () => {
      actionTimeoutsRef.current.forEach((timeoutId) => {
        window.clearTimeout(timeoutId);
      });
      actionTimeoutsRef.current.clear();
    };
  }, []);

  const patchSettings = (patch: Partial<DashboardSettings>): void => {
    dispatch({ type: "settings-patch", patch });
  };

  const sendAction: SendAction = (action, accountId, payload) => {
    const requestId = createActionRequestId();
    dispatch({
      type: "request-action",
      request: {
        requestId,
        action,
        accountId,
        payload: isRetryableDashboardAction(action) ? payload : undefined,
        requestedAt: Date.now()
      }
    });
    postMessageToHost({
      type: "dashboard:action",
      action,
      accountId,
      requestId,
      payload
    });
  };

  const sendSetting = (key: DashboardSettingKey, value: DashboardSettingValue): void => {
    postMessageToHost({
      type: "dashboard:setting",
      key,
      value
    });
  };

  const isActionPending = (action: DashboardActionName, accountId?: string): boolean =>
    state.pendingActions.some((request) => request.action === action && request.accountId === accountId);

  const hasGlobalPendingAction = state.pendingActions.some(
    (request) => request.accountId == null && BLOCKING_GLOBAL_ACTIONS.has(request.action)
  );

  return {
    patchSettings,
    sendAction,
    sendSetting,
    isActionPending,
    hasGlobalPendingAction
  };
}
