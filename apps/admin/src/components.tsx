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

export type ReviewSurface = 'web_reviewed' | 'headset_worn' | 'automated' | null | undefined;

export function ReviewSurfaceBadge({
  reviewSurface,
  environmentTier,
}: {
  reviewSurface: ReviewSurface;
  environmentTier?: string | null;
}) {
  let badge: ReactNode;
  if (reviewSurface === 'web_reviewed') {
    badge = (
      <span className="review-surface-badge web-reviewed" data-testid="review-surface-web-reviewed">
        WEB-REVIEWED VERDICT · BROWSER ONLY — NOT HEADSET-WORN
      </span>
    );
  } else if (reviewSurface === 'headset_worn') {
    badge = (
      <span className="review-surface-badge headset-worn" data-testid="review-surface-headset-worn">
        HEADSET-WORN VERDICT · QUEST 3
      </span>
    );
  } else if (reviewSurface === 'automated') {
    badge = (
      <span className="review-surface-badge automated" data-testid="review-surface-automated">
        AUTOMATED · UNSEALED
      </span>
    );
  } else {
    badge = (
      <span className="review-surface-badge unspecified" data-testid="review-surface-unspecified">
        HUMAN VERDICT · SURFACE UNSPECIFIED
      </span>
    );
  }
  // Descriptive only, shown plainly next to the badge when the evidence
  // row carries a tier; never inferred from the review surface.
  return (
    <>
      {badge}
      {environmentTier ? (
        <span className="environment-tier-label" data-testid="environment-tier">
          {environmentTier}
        </span>
      ) : null}
    </>
  );
}

export type ReviewSurfaceChoiceValue = 'web_reviewed' | 'headset_worn';

// Explicit review-surface choice for recording a human verdict. Starts
// unset (null): nothing is pre-selected, and headset_worn is never the
// silent default — the reviewer must state where the verdict actually
// happened. A web-reviewed (browser-only) verdict is recorded as
// web_reviewed and can never satisfy a headset-worn requirement.
export function ReviewSurfaceChoice({
  value,
  onChange,
  testIdPrefix,
  disabled = false,
}: {
  value: ReviewSurfaceChoiceValue | null;
  onChange: (value: ReviewSurfaceChoiceValue) => void;
  testIdPrefix: string;
  disabled?: boolean;
}) {
  return (
    <fieldset data-testid={`${testIdPrefix}-group`} disabled={disabled}>
      <legend className="kicker">REVIEW SURFACE · WHERE DID THIS VERDICT HAPPEN?</legend>
      <div className="grid-2">
        <button
          type="button"
          className="choice"
          data-testid={`${testIdPrefix}-web-reviewed`}
          aria-pressed={value === 'web_reviewed'}
          disabled={disabled}
          onClick={() => onChange('web_reviewed')}
        >
          Web-reviewed (browser only)
        </button>
        <button
          type="button"
          className="choice"
          data-testid={`${testIdPrefix}-headset-worn`}
          aria-pressed={value === 'headset_worn'}
          disabled={disabled}
          onClick={() => onChange('headset_worn')}
        >
          Headset-worn (Quest 3)
        </button>
      </div>
      {value === 'web_reviewed' ? (
        <p>Browser-only verdict: counts as web-reviewed, never as headset-worn proof.</p>
      ) : null}
    </fieldset>
  );
}

export function LockedIntentBar({
  constraints,
  intentVersion,
}: {
  constraints: string[];
  intentVersion?: number | null;
}) {
  // State only what the loaded project proves: no version or locked badge
  // before console state arrives, no charter at version 0, no immutability
  // claim for a charter with no locked constraints, and no recorded-charter
  // claims for fractional or unsafe version values.
  let heading: string;
  let detail: string;
  let showBadge = false;
  const isRecordedCharterVersion =
    typeof intentVersion === 'number' && Number.isSafeInteger(intentVersion) && intentVersion > 0;
  const isKnownNoCharter =
    typeof intentVersion === 'number' && Number.isSafeInteger(intentVersion) && intentVersion <= 0;
  if (isRecordedCharterVersion) {
    if (constraints.length === 0) {
      heading = `DURABLE INTENT · CHARTER V${intentVersion}`;
      detail = 'No locked constraints are recorded for this charter.';
    } else {
      heading = `LOCKED DURABLE INTENT · CHARTER V${intentVersion} · IMMUTABLE WITHOUT FORMAL AMENDMENT`;
      detail = constraints.join(' · ');
      showBadge = true;
    }
  } else if (isKnownNoCharter) {
    heading = 'DURABLE INTENT';
    detail = 'No charter is recorded for this project.';
  } else {
    heading = 'DURABLE INTENT';
    detail = constraints.length > 0 ? constraints.join(' · ') : 'Console state has not loaded yet.';
  }
  return (
    <section className="locked" data-testid="locked-intent-bar" aria-label={heading}>
      <div>
        <strong>{heading}</strong>
        <div>{detail}</div>
      </div>
      {showBadge ? <span className="badge">CHARTER LOCKED</span> : null}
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
  pressed,
  onClick,
  type = 'button',
}: {
  children: ReactNode;
  tone?: 'default' | 'primary' | 'go' | 'dark';
  testId: string;
  disabled?: boolean;
  pressed?: boolean;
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
      aria-pressed={pressed}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
