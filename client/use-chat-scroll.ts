import { useLayoutEffect, useRef, useState } from "react";
import type { NativeScrollEvent, NativeSyntheticEvent, ScrollView, View } from "react-native";

/** Follow the tail only until the reader leaves it. Anchor older pages to a row,
 * not the whole content height: a live answer can grow at the other end too. */
export function useChatScroll(agentId: string | null, lastSeq: number | undefined, focusRow: string | null | undefined, searching: boolean) {
  const scroll = useRef<ScrollView>(null);
  const body = useRef<View>(null);
  const first = useRef<View | null>(null);
  const match = useRef<View | null>(null);
  const offset = useRef(0);
  const following = useRef(true);
  const anchor = useRef<{ row: View; distance: number } | null>(null);
  const [readingFrom, setReadingFrom] = useState<number | null>(null);

  function markReading() {
    if (!following.current) return;
    following.current = false;
    setReadingFrom(lastSeq ?? -1);
  }
  function follow() {
    following.current = true;
    anchor.current = null;
    setReadingFrom(null);
  }
  function scrollTo(y: number) {
    offset.current = Math.max(0, y);
    scroll.current?.scrollTo({ y: offset.current, animated: false });
  }

  useLayoutEffect(() => {
    offset.current = 0;
    follow();
  }, [agentId]);
  useLayoutEffect(() => {
    const row = match.current;
    if (!focusRow || !row || !body.current) return;
    anchor.current = null;
    markReading();
    row.measureLayout(body.current, (_, y) => {
      if (match.current === row) scrollTo(y - 12);
    });
  }, [agentId, focusRow]);

  function onScroll({ nativeEvent: event }: NativeSyntheticEvent<NativeScrollEvent>) {
    const y = Math.max(0, event.contentOffset.y);
    if (Math.abs(offset.current - y) > 1) anchor.current = null;
    offset.current = y;
    if (event.contentSize.height - event.layoutMeasurement.height - y > 24) markReading();
    else if (!following.current) follow();
  }
  function loadOlder(load: () => void) {
    const row = first.current;
    const container = body.current;
    if (!row || !container) {
      load();
      return;
    }
    // On web, a change in y alone need not trigger onLayout on an existing row.
    row.measureLayout(container, (_, y) => {
      if (container !== body.current) return;
      markReading();
      anchor.current = { row, distance: y - offset.current };
      load();
    }, load);
  }
  function followTail() {
    const ref = anchor.current;
    if (ref && body.current) {
      ref.row.measureLayout(body.current, (_, y) => {
        if (anchor.current === ref) scrollTo(y - ref.distance);
      });
    } else if (following.current && !searching) scroll.current?.scrollToEnd({ animated: false });
  }
  function latest() {
    follow();
    scroll.current?.scrollToEnd({ animated: false });
  }
  return {
    scroll, body, first, match, onScroll, loadOlder, followTail, latest,
    away: readingFrom !== null,
    hasNew: readingFrom !== null && lastSeq !== undefined && lastSeq > readingFrom,
  };
}
