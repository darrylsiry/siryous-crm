"use client";

import { useEffect, useRef } from "react";
import { useToast } from "@/components/Toaster";

/**
 * Shows a server action's message (lib/flash.ts) as a toast once, on the
 * page the action landed on, then rewrites the URL to `cleanHref` so a
 * reload or a copied link doesn't carry the key.
 */
export default function FlashToast({ message, cleanHref }: { message: string; cleanHref: string }) {
  const toast = useToast();
  const shown = useRef(false);
  useEffect(() => {
    if (shown.current) return;
    shown.current = true;
    toast(message);
    try {
      window.history.replaceState(window.history.state, "", cleanHref);
    } catch {
      /* the toast still showed; the URL just keeps the key until it expires */
    }
  }, [message, cleanHref, toast]);
  return null;
}
