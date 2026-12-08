"use client";

import { getDocument, GlobalWorkerOptions, type PDFDocumentLoadingTask, type PDFDocumentProxy, type RenderTask } from "pdfjs-dist";
import { useEffect, useRef, useState } from "react";
import styles from "./contract-pdf-viewer.module.css";

GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();

type ContractPdfState =
  | { src: string; status: "ready"; document: PDFDocumentProxy }
  | { src: string; status: "error"; message: string }
  | null;

type ContractPdfViewerProps = {
  src: string;
  title: string;
  className: string;
};

export function ContractPdfViewer({ src, title, className }: ContractPdfViewerProps) {
  const [pdfState, setPdfState] = useState<ContractPdfState>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [renderProgress, setRenderProgress] = useState<{ src: string; completed: number } | null>(null);
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const canvases = useRef<Array<HTMLCanvasElement | null>>([]);
  const currentState = pdfState?.src === src ? pdfState : null;
  const document = currentState?.status === "ready" ? currentState.document : null;
  const completedPages = renderProgress?.src === src ? renderProgress.completed : 0;

  useEffect(() => {
    const element = viewerRef.current;
    if (!element) return;
    const measure = () => setContainerWidth(Math.max(240, Math.floor(element.clientWidth - 24)));
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    let loadingTask: PDFDocumentLoadingTask | null = null;

    void (async () => {
      const response = await fetch(src, { credentials: "same-origin", cache: "no-store", signal: controller.signal });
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
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!bytes.length) throw new Error("O PDF do contrato está vazio.");

      loadingTask = getDocument({ data: bytes });
      const loadedDocument = await loadingTask.promise;
      if (!active) return;
      setPdfState({ src, status: "ready", document: loadedDocument });
    })().catch((error: unknown) => {
      if (!active || controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : "Não foi possível carregar o PDF do contrato.";
      setPdfState({ src, status: "error", message });
    });

    return () => {
      active = false;
      controller.abort();
      if (loadingTask) void loadingTask.destroy();
    };
  }, [src]);

  useEffect(() => {
    if (!document || containerWidth <= 0) return;
    let active = true;
    const renderTasks: RenderTask[] = [];

    void (async () => {
      for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
        if (!active) return;
        const canvas = canvases.current[pageNumber - 1];
        if (!canvas) continue;
        const page = await document.getPage(pageNumber);
        const originalViewport = page.getViewport({ scale: 1 });
        const scale = Math.min(containerWidth / originalViewport.width, 2.5);
        const viewport = page.getViewport({ scale });
        const outputScale = Math.min(window.devicePixelRatio || 1, 2);
        const context = canvas.getContext("2d", { alpha: false });
        if (!context) throw new Error("O navegador não conseguiu preparar a visualização do contrato.");

        canvas.width = Math.ceil(viewport.width * outputScale);
        canvas.height = Math.ceil(viewport.height * outputScale);
        canvas.style.width = `${Math.ceil(viewport.width)}px`;
        canvas.style.height = `${Math.ceil(viewport.height)}px`;
        const task = page.render({
          canvas,
          canvasContext: context,
          viewport,
          transform: outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0],
        });
        renderTasks.push(task);
        await task.promise;
        page.cleanup();
        if (active) setRenderProgress({ src, completed: pageNumber });
      }
    })().catch(() => {
      if (active) setPdfState({ src, status: "error", message: "Não foi possível renderizar este PDF no navegador." });
    });

    return () => {
      active = false;
      renderTasks.forEach((task) => task.cancel());
    };
  }, [containerWidth, document, src]);

  return (
    <div className={styles.viewer}>
      {currentState?.status === "ready" && (
        <div className={styles.toolbar}>
          <span>{document?.numPages} {document?.numPages === 1 ? "página" : "páginas"}</span>
          <a className={styles.openLink} href={src} target="_blank" rel="noreferrer">Abrir PDF original</a>
        </div>
      )}
      <div className={`${className} ${styles.pages}`} ref={viewerRef} aria-label={title}>
        {!currentState && <p className={styles.status} role="status">Carregando contrato em PDF…</p>}
        {currentState?.status === "error" && (
          <div className={styles.error} role="alert">
            <p>{currentState.message}</p>
            <a href={src} target="_blank" rel="noreferrer">Abrir o PDF original em nova aba</a>
          </div>
        )}
        {document && <div className={styles.pageStack}>
          {Array.from({ length: document.numPages }, (_, index) => (
            <canvas
              key={index + 1}
              ref={(element) => { canvases.current[index] = element; }}
              className={styles.page}
              aria-label={`Página ${index + 1} do contrato`}
            />
          ))}
          {completedPages < document.numPages && <p className={styles.progress} role="status">Carregando páginas {completedPages} de {document.numPages}…</p>}
        </div>}
      </div>
    </div>
  );
}
