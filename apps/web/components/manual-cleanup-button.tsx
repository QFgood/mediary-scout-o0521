"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

export function ManualCleanupButton({ target, basePath, seasonNumber }: {
  target: { id: string; storageId: string | null };
  basePath: string;
  seasonNumber?: number;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const submitting = useRef(false);
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function cleanup() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/library/${encodeURIComponent(target.id)}/cleanup`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ storageId: target.storageId }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.status !== "cleaned") throw new Error(result.error || "清理失败，请稍后重试。");
      dialog.current?.close();
      const query = new URLSearchParams({ tab: "library", cleaned: "1" });
      router.replace(`${basePath}?${query}`);
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "清理失败，请稍后重试。");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return <>
    <button type="button" className="ghost-button danger" disabled={busy} onClick={() => {
      setError("");
      dialog.current?.showModal();
    }}>{seasonNumber === undefined ? "手动清理" : `清理第 ${seasonNumber} 季`}</button>
    <dialog ref={dialog} className="error-report-dialog" aria-label="确认手动清理" style={{ background: "#000", color: "#fff" }}
      onCancel={(event) => { if (busy) event.preventDefault(); }}>
      <h2>确认手动清理？</h2>
      <p>{seasonNumber === undefined ? "清理巡影记录的夸克网盘文件，并将该作品移出媒体库。此操作无法撤销。"
        : `清理第 ${seasonNumber} 季的夸克网盘文件，并将该季移出媒体库。此操作无法撤销。`}</p>
      {error && <p role="alert">{error}</p>}
      <div className="hub-actions">
        <button type="button" className="ghost-button" disabled={busy} onClick={() => dialog.current?.close()}>取消</button>
        <button type="button" className="ghost-button danger" disabled={busy} onClick={() => void cleanup()}>
          {busy ? "正在清理…" : "确认清理"}
        </button>
      </div>
    </dialog>
  </>;
}

export function ManualCleanupToast() {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const id = window.setTimeout(() => setVisible(false), 4500);
    return () => window.clearTimeout(id);
  }, []);
  if (!visible) return null;
  return <div className="um-toast-row" role="status"><div className="um-toast">清理完成，已移出媒体库。</div></div>;
}
