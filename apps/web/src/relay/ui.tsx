/**
 * Relay design-system components.
 *
 * Small, single-purpose, presentational: each one maps to one class (or a
 * small set) in relay.css and carries no Relay logic. RelayApp composes
 * these; nothing else in the app imports them.
 *
 * There are no eyebrow labels anywhere in this system: sections open
 * with their heading, never with a small caps line above it.
 */
import type { ButtonHTMLAttributes, ReactNode } from "react";

/* ------------------------------------------------------------------ */
/* Button                                                              */
/* ------------------------------------------------------------------ */

export type RelayButtonVariant = "primary" | "ghost" | "danger";

interface RelayButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: RelayButtonVariant;
}

export function RelayButton({ variant = "primary", className = "", ...rest }: RelayButtonProps) {
  return (
    <button
      {...rest}
      className={`relay-btn relay-btn--${variant}${className ? ` ${className}` : ""}`}
    />
  );
}

/* ------------------------------------------------------------------ */
/* Card                                                                */
/* ------------------------------------------------------------------ */

interface RelayCardProps {
  title?: string;
  featured?: boolean;
  flat?: boolean;
  className?: string;
  children: ReactNode;
}

export function RelayCard({ title, featured, flat, className = "", children }: RelayCardProps) {
  const classes = [
    "relay-card",
    featured ? "relay-card--featured" : "",
    flat ? "relay-card--flat" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <section className={classes}>
      {title && <h2 className="relay-card__title">{title}</h2>}
      <div className="relay-card__body">{children}</div>
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Badge                                                               */
/* ------------------------------------------------------------------ */

export type RelayBadgeTone = "gold" | "muted" | "danger" | "outline";

export function RelayBadge({ tone = "outline", children }: { tone?: RelayBadgeTone; children: ReactNode }) {
  return <span className={`relay-badge relay-badge--${tone}`}>{children}</span>;
}

/** Recipient verification status → badge tone. */
export function recipientTone(status: string): RelayBadgeTone {
  if (status === "on-chain-registered" || status === "signature-verified") return "gold";
  if (status === "unverified") return "danger";
  return "muted";
}

/* ------------------------------------------------------------------ */
/* Alert                                                               */
/* ------------------------------------------------------------------ */

export function RelayAlert({ kind, children }: { kind: "error" | "notice"; children: ReactNode }) {
  return (
    <div
      className={`relay-alert relay-alert--${kind}`}
      role={kind === "error" ? "alert" : "status"}
    >
      <span aria-hidden="true">{kind === "error" ? "✕" : "◆"}</span>
      <span>{children}</span>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Field, section head, stat, empty state, busy                        */
/* ------------------------------------------------------------------ */

export function RelayField({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="relay-field">
      <span className="relay-field__label">{label}</span>
      {children}
      {hint && <span className="relay-field__hint">{hint}</span>}
    </label>
  );
}

export function RelaySectionHead({
  title,
  lede,
  level = 1,
}: {
  title: string;
  lede?: string;
  level?: 1 | 2;
}) {
  const TitleTag = level === 1 ? "h1" : "h2";
  return (
    <div className="relay-section-head">
      <TitleTag className={level === 1 ? "relay-h1" : "relay-h2"}>{title}</TitleTag>
      {lede && <p className="relay-lede">{lede}</p>}
    </div>
  );
}

export function RelayStat({ value, label }: { value: number | string; label: string }) {
  return (
    <div className="relay-stat">
      <span className="relay-stat__value">{value}</span>
      <span className="relay-stat__label">{label}</span>
    </div>
  );
}

export function RelayEmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="relay-empty">
      <h3 className="relay-empty__title">{title}</h3>
      {children}
    </div>
  );
}

export function RelayBusy() {
  return (
    <p className="relay-busy" role="status">
      <span className="relay-busy__ring" aria-hidden="true" />
      Working…
    </p>
  );
}

/* ------------------------------------------------------------------ */
/* Brand + navigation                                                  */
/* ------------------------------------------------------------------ */

export function RelayBrand({ onHome }: { onHome: () => void }) {
  return (
    <button type="button" className="relay-brand" onClick={onHome} aria-label="Vaultora Relay — home">
      <span className="relay-mark" aria-hidden="true">◆</span>
      <span className="relay-wordmark">Vaultora Relay</span>
    </button>
  );
}

export interface RelayNavItem {
  id: string;
  label: string;
}

export function RelayNav({
  items,
  activeId,
  onNavigate,
}: {
  items: RelayNavItem[];
  activeId: string;
  onNavigate: (id: string) => void;
}) {
  return (
    <nav className="relay-nav" aria-label="Relay sections">
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className="relay-nav__link"
          aria-current={item.id === activeId ? "page" : undefined}
          onClick={() => onNavigate(item.id)}
        >
          {item.label}
        </button>
      ))}
    </nav>
  );
}
