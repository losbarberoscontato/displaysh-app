"use client";

import { X } from "lucide-react";
import styles from "./connected-client.module.css";

export function InternalLinkModal({
  url,
  title,
  withinBooking = false,
  onClose,
}: {
  url: string;
  title: string;
  withinBooking?: boolean;
  onClose: () => void;
}) {
  return (
    <div className={`${styles.internalLinkOverlay} ${withinBooking ? styles.internalLinkWithinBooking : styles.internalLinkStandalone}`} role="presentation">
      <section className={styles.internalLinkWindow} role="dialog" aria-modal="true" aria-labelledby="internal-link-title">
        <header className={styles.internalLinkHeader}>
          <h2 id="internal-link-title">{title}</h2>
          <button type="button" className={styles.internalLinkClose} aria-label="Fechar link externo" onClick={onClose}>
            <X size={20} aria-hidden="true" />
          </button>
        </header>
        <iframe
          className={styles.internalLinkFrame}
          src={url}
          title={title}
          referrerPolicy="no-referrer"
          sandbox="allow-forms allow-scripts"
        />
      </section>
    </div>
  );
}
