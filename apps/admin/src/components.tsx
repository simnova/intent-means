import type { ReactNode } from 'react';

export function CaliperMark() {
  return (
    <span className="mark" aria-hidden="true">
      F<i />
    </span>
  );
}

export function UnsealedSocket({ children }: { children: ReactNode }) {
  return (
    <div className="unsealed" data-testid="unsealed-socket" role="status">
      {children}
    </div>
  );
}

export function StruckVerdictStamp({
  title,
  quote,
  meta,
}: {
  title: string;
  quote: string;
  meta: string;
}) {
  return (
    <figure className="stamp" data-testid="struck-verdict-stamp">
      <strong>{title}</strong>
      <blockquote className="serif">{quote}</blockquote>
      <figcaption className="mono">{meta}</figcaption>
    </figure>
  );
}

export function LockedIntentBar({ constraints }: { constraints: string[] }) {
  return (
    <section className="locked" data-testid="locked-intent-bar" aria-label="Locked durable intent">
      <div>
        <strong>LOCKED DURABLE INTENT · CHARTER V4 · IMMUTABLE WITHOUT FORMAL AMENDMENT</strong>
        <div>
          {constraints.join(' · ') ||
            'Purpose, Hard Constraints, and Watched Paths remain immutable.'}
        </div>
      </div>
      <span className="badge">CHARTER LOCKED</span>
    </section>
  );
}

export function ProvenanceDrawer({ children }: { children: ReactNode }) {
  return (
    <details className="provenance" data-testid="provenance-drawer">
      <summary>› Technical provenance</summary>
      <div data-testid="provenance-drawer-body">{children}</div>
    </details>
  );
}

export function StaleHeadGuard({
  reviewedSha,
  newestSha,
}: {
  reviewedSha: string;
  newestSha: string;
}) {
  return (
    <section className="stale" data-testid="stale-head-guard" role="alert">
      <div className="kicker">STALE-HEAD GUARD · BORROWED LEGITIMACY BLOCKED</div>
      <p>
        A newer engineering commit landed on this branch while you were testing in the headset. Your
        verdict cannot be silently applied to untested code.
      </p>
      <p className="mono">
        SHA {reviewedSha.slice(0, 7)} reviewed · newest {newestSha.slice(0, 7)}
      </p>
    </section>
  );
}

export function ThrowSwitch({
  children,
  tone = 'default',
  testId,
  disabled,
  onClick,
  type = 'button',
}: {
  children: ReactNode;
  tone?: 'default' | 'primary' | 'go' | 'dark';
  testId: string;
  disabled?: boolean;
  onClick?: () => void;
  type?: 'button' | 'submit';
}) {
  const toneClass = tone === 'default' ? '' : ` ${tone === 'primary' ? 'primary' : tone}`;
  return (
    <button
      type={type}
      className={`switch${toneClass}`}
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
