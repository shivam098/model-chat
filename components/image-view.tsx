"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Download, ExternalLink, ImageOff, X } from "lucide-react";

const IMAGE_NAME = /\.(png|jpe?g|gif|webp|svg|bmp|dib|tiff?|avif|heic|heif|ico|jxl|jp2)$/i;
/** True for files that are images, whether or not the chat can show them. */
export const isImageFile = (file: { name: string; mimeType?: string }) => Boolean(file.mimeType?.startsWith("image/")) || IMAGE_NAME.test(file.name);

/** An image that can't be shown here: what it is, and its download (or another action, such as a rescan, when there's nothing to download). */
export function ImagePlaceholder({ name, download, meta, reason, action }: { name: string; download?: string; meta?: string; reason?: string; action?: ReactNode }) {
  return <figure className="gen-image placeholder" aria-label={`${name} (can't be shown here)`}>
    <div className="gen-image-missing"><ImageOff size={22} aria-hidden="true" /><span>{reason || "This image can't be shown here."}</span></div>
    <figcaption><span title={name}>{name}</span>{meta && <small>{meta}</small>}{action}{download && <a className="gen-image-save" href={download} download={name} aria-label={`Download ${name}`} title="Download"><Download size={15} aria-hidden="true" /><span>Download</span></a>}</figcaption>
  </figure>;
}

/**
 * A generated image shown in the conversation, like ChatGPT: large in the reply, opens full screen on click or tap, and
 * has a download button. If the browser can't load it, it becomes a placeholder with the download.
 */
export function ImageTile({ src, download, name, meta, compact = false }: { src: string; download: string; name: string; meta?: string; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  if (failed) return <ImagePlaceholder name={name} download={download} meta={meta} />;
  return <figure className={`gen-image ${compact ? "compact" : ""}`}>
    <div className="gen-image-frame">
      <button type="button" ref={opener} className="gen-image-open" aria-label={`Open ${name} full size`} onClick={() => setOpen(true)}>
        <img src={src} alt={name} loading="lazy" decoding="async" onError={() => setFailed(true)} />
      </button>
      <a className="gen-image-download" href={download} download={name} aria-label={`Download ${name}`} title="Download"><Download size={16} aria-hidden="true" /></a>
    </div>
    <figcaption><span title={name}>{name}</span>{meta && <small>{meta}</small>}</figcaption>
    {open && <Lightbox src={src} download={download} name={name} onClose={() => { setOpen(false); opener.current?.focus({ preventScroll: true }); }} />}
  </figure>;
}

function Lightbox({ src, download, name, onClose }: { src: string; download: string; name: string; onClose: () => void }) {
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    close.current?.focus();
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } };
    document.addEventListener("keydown", key, true);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.removeEventListener("keydown", key, true); document.body.style.overflow = overflow; };
  }, [onClose]);
  return createPortal(<div className="lightbox" role="dialog" aria-modal="true" aria-label={name} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="lightbox-bar">
      <span className="lightbox-name" title={name}>{name}</span>
      <a className="icon-button" href={download} download={name} aria-label={`Download ${name}`} title="Download"><Download size={18} aria-hidden="true" /></a>
      <a className="icon-button" href={src} target="_blank" rel="noopener noreferrer" aria-label={`Open ${name} in a new tab`} title="Open in a new tab"><ExternalLink size={18} aria-hidden="true" /></a>
      <button type="button" ref={close} className="icon-button" aria-label="Close image" title="Close" onClick={onClose}><X size={18} aria-hidden="true" /></button>
    </div>
    <img className="lightbox-image" src={src} alt={name} onClick={event => event.stopPropagation()} />
  </div>, document.body);
}
