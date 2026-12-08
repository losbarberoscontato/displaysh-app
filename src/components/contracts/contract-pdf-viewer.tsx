"use client";

import { useEffect, useState } from "react";
import styles from "./contract-pdf-viewer.module.css";

type ContractPdfState =
  | { src: string; status: "ready"; objectUrl: string }
  | { src: string; status: "error"; message: string }
  | null;

type ContractPdfViewerProps = {
  src: string;
  title: string;
  className: string;
};

export function ContractPdfViewer({ src, title, className }: ContractPdfViewerProps) {
  const [pdfState, setPdfState] = useState<ContractPdfState>(null);
  const currentState = pdfState?.src === src ? pdfState : null;

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    let objectUrl: string | null = null;

    void fetch(src, { credentials: "same-origin", cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          const message = response.status === 401
            ? "Sua sessão expirou. Entre novamente para abrir o contrato."
            : response.status === 403
              ? "Você não tem acesso a este contrato."
              : "Não foi possível gerar o PDF do contrato.";
          throw new Error(message);
        }
        if (!response.headers.get("content-type")?.toLowerCase().includes("application/pdf")) {
          throw new Error("O servidor não retornou um arquivo PDF.");
        }
        const file = await response.blob();
        if (file.size === 0) throw new Error("O PDF do contrato está vazio.");
        const nextObjectUrl = URL.createObjectURL(file);
        if (!active) {
          URL.revokeObjectURL(nextObjectUrl);
          return;
        }
        objectUrl = nextObjectUrl;
        setPdfState({ src, status: "ready", objectUrl: nextObjectUrl });
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : "Não foi possível carregar o PDF do contrato.";
        setPdfState({ src, status: "error", message });
      });

    return () => {
      active = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [src]);

  return (
    <div className={styles.viewer}>
      {!currentState && <p className={styles.status} role="status">Carregando contrato em PDF…</p>}
      {currentState?.status === "error" && (
        <div className={styles.error} role="alert">
          <p>{currentState.message}</p>
          <a href={src} target="_blank" rel="noreferrer">Tentar abrir o PDF em nova aba</a>
        </div>
      )}
      {currentState?.status === "ready" && <>
        <a className={styles.openLink} href={currentState.objectUrl} target="_blank" rel="noreferrer">
          Abrir PDF em nova aba
        </a>
        <iframe className={className} src={currentState.objectUrl} title={title} />
      </>}
    </div>
  );
}
