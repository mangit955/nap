"use client";

import { useEffect, useState } from "react";

/**
 * True while `value` is, and for `ms` after it stops being. The Computer tab keeps its live
 * connection for a while after it is left, so coming back to it is not another wait for the
 * desktop and the VNC handshake.
 */
export function useLingering(value: boolean, ms: number): boolean {
  const [lingering, setLingering] = useState(value);
  useEffect(() => {
    if (value) {
      setLingering(true);
      return;
    }
    const timer = setTimeout(() => setLingering(false), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return value || lingering;
}
