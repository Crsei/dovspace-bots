import { useRpc } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { botsRoutineStatusRpc, type BotRunStatus } from "../shared/rpc";

export function useRoutineStatus(intervalMs: number) {
  const statusRpc = useRpc(botsRoutineStatusRpc);
  const [snapshot, setSnapshot] = useState<{ status: BotRunStatus; now: Date } | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++request.current;
    try {
      const status = await statusRpc({});
      if (id === request.current) {
        setSnapshot({ status, now: new Date() });
        setFailed(false);
      }
    } catch {
      if (id === request.current) setFailed(true);
    }
  }, [statusRpc]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), intervalMs);
    return () => {
      clearInterval(timer);
      request.current++;
    };
  }, [intervalMs, refresh]);
  return { snapshot, failed, refresh };
}
