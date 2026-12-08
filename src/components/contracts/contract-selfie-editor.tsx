"use client";

import { useEffect, useRef, useState, type PointerEvent } from "react";
import styles from "./contract-selfie-editor.module.css";

const CROP_SIZE = 320;
const EXPORT_SIZE = 1024;

type Point = { x: number; y: number };

function cropScale(image: HTMLImageElement, zoom: number) {
  return Math.max(CROP_SIZE / image.naturalWidth, CROP_SIZE / image.naturalHeight) * zoom;
}

function clampOffset(point: Point, image: HTMLImageElement, scale: number): Point {
  return {
    x: Math.min(0, Math.max(CROP_SIZE - image.naturalWidth * scale, point.x)),
    y: Math.min(0, Math.max(CROP_SIZE - image.naturalHeight * scale, point.y)),
  };
}

export function ContractSelfieEditor({
  sourceFile,
  onSave,
  onRetake,
}: {
  sourceFile: File;
  onSave: (file: File) => Promise<void>;
  onRetake: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const dragRef = useRef<{ pointer: Point; offset: Point } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState<Point>({ x: 0, y: 0 });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const image = new Image();
    const objectUrl = URL.createObjectURL(sourceFile);
    let active = true;
    image.onload = () => {
      if (!active) return;
      imageRef.current = image;
      const scale = cropScale(image, 1);
      setZoom(1);
      setOffset(clampOffset({
        x: (CROP_SIZE - image.naturalWidth * scale) / 2,
        y: (CROP_SIZE - image.naturalHeight * scale) / 2,
      }, image, scale));
      setLoaded(true);
    };
    image.onerror = () => { if (active) { setLoaded(false); setLoadError(true); } };
    image.src = objectUrl;
    return () => {
      active = false;
      imageRef.current = null;
      URL.revokeObjectURL(objectUrl);
    };
  }, [sourceFile]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const image = imageRef.current;
    if (!canvas || !image || !loaded) return;
    canvas.width = CROP_SIZE;
    canvas.height = CROP_SIZE;
    const context = canvas.getContext("2d");
    if (!context) return;
    const scale = cropScale(image, zoom);
    const safeOffset = clampOffset(offset, image, scale);
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, CROP_SIZE, CROP_SIZE);
    context.drawImage(image, safeOffset.x, safeOffset.y, image.naturalWidth * scale, image.naturalHeight * scale);
  }, [loaded, offset, zoom]);

  function moveCrop(event: PointerEvent<HTMLCanvasElement>) {
    const drag = dragRef.current;
    const image = imageRef.current;
    if (!drag || !image) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const factor = CROP_SIZE / Math.max(1, rect.width);
    const scale = cropScale(image, zoom);
    setOffset(clampOffset({
      x: drag.offset.x + (event.clientX - drag.pointer.x) * factor,
      y: drag.offset.y + (event.clientY - drag.pointer.y) * factor,
    }, image, scale));
  }

  function changeZoom(nextZoom: number) {
    const image = imageRef.current;
    if (!image) return;
    const before = cropScale(image, zoom);
    const after = cropScale(image, nextZoom);
    setOffset((current) => clampOffset({
      x: CROP_SIZE / 2 - ((CROP_SIZE / 2 - current.x) / before) * after,
      y: CROP_SIZE / 2 - ((CROP_SIZE / 2 - current.y) / before) * after,
    }, image, after));
    setZoom(nextZoom);
  }

  async function saveCrop() {
    const image = imageRef.current;
    if (!image || !loaded || saving) return;
    const scale = cropScale(image, zoom);
    const safeOffset = clampOffset(offset, image, scale);
    const sourceX = -safeOffset.x / scale;
    const sourceY = -safeOffset.y / scale;
    const sourceSize = CROP_SIZE / scale;
    const output = window.document.createElement("canvas");
    output.width = EXPORT_SIZE;
    output.height = EXPORT_SIZE;
    const context = output.getContext("2d");
    if (!context) return;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, EXPORT_SIZE, EXPORT_SIZE);
    context.drawImage(image, sourceX, sourceY, sourceSize, sourceSize, 0, 0, EXPORT_SIZE, EXPORT_SIZE);
    setSaving(true);
    setSaveError(null);
    try {
      const blob = await new Promise<Blob | null>((resolve) => output.toBlob(resolve, "image/jpeg", 0.88));
      if (!blob) throw new Error("Não foi possível preparar a selfie. Tente novamente.");
      await onSave(new File([blob], `selfie-${Date.now()}.jpg`, { type: "image/jpeg", lastModified: Date.now() }));
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Não foi possível salvar a selfie. Tente novamente.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className={styles.editor} aria-label="Ajustar selfie para o contrato">
      <p>Arraste a foto para ajustar o recorte e use o controle para aproximar.</p>
      {loadError && <p role="alert">Não foi possível abrir essa imagem. Tire outra selfie.</p>}
      {saveError && <p role="alert">{saveError}</p>}
      <canvas
        ref={canvasRef}
        className={styles.cropCanvas}
        width={CROP_SIZE}
        height={CROP_SIZE}
        aria-label="Área de recorte da selfie"
        onPointerDown={(event) => {
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          dragRef.current = { pointer: { x: event.clientX, y: event.clientY }, offset };
        }}
        onPointerMove={moveCrop}
        onPointerUp={() => { dragRef.current = null; }}
        onPointerCancel={() => { dragRef.current = null; }}
      />
      <label className={styles.zoomControl}>
        Zoom
        <input type="range" min="1" max="3" step="0.05" value={zoom} onChange={(event) => changeZoom(Number(event.target.value))} disabled={!loaded} />
      </label>
      <div className={styles.editorActions}>
        <button type="button" className={styles.secondary} onClick={onRetake} disabled={saving}>Refazer</button>
        <button type="button" className={styles.primary} onClick={saveCrop} disabled={!loaded || saving}>{saving ? "Salvando…" : "Salvar"}</button>
      </div>
    </section>
  );
}
