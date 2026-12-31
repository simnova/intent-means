import type { BoundedContextView, GlossaryTermView } from './api';

export function BoundedContextMap({ contexts }: { contexts: BoundedContextView[] | null }) {
  return (
    <section className="card" data-testid="bounded-contexts" style={{ marginTop: 16 }}>
      <div className="kicker">BOUNDED CONTEXTS · INTENT-LAYER MAP</div>
      <h2>Human-owned context boundaries</h2>
      {contexts === null ? (
        <p>Console state has not loaded yet.</p>
      ) : contexts.length === 0 ? (
        <p>No Bounded Contexts recorded for this project.</p>
      ) : (
        <div className="grid-2">
          {contexts.map((context) => {
            const keyId = `bounded-context-${context.context_key}-key`;
            const nameId = `bounded-context-${context.context_key}-name`;
            return (
              <article
                key={context.context_key}
                className="card titanium"
                data-testid="bounded-context"
                aria-labelledby={`${keyId} ${nameId}`}
              >
                <div className="kicker" id={keyId}>
                  {context.context_key}
                </div>
                <h2 id={nameId}>{context.name}</h2>
                <p>{context.purpose}</p>
                <p className="mono">{context.watch_paths.join(' · ') || 'no watch paths'}</p>
                <p className="mono">Status: {context.status}</p>
                <p>
                  Owns {context.owned_concepts.join(', ') || 'no named concepts'}. Upstream{' '}
                  {context.upstream_contexts.join(', ') || 'none'}. Downstream{' '}
                  {context.downstream_contexts.join(', ') || 'none'}.
                </p>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function UbiquitousLanguageList({ terms }: { terms: GlossaryTermView[] | null }) {
  return (
    <section className="card" data-testid="ubiquitous-language" style={{ marginTop: 16 }}>
      <div className="kicker">UBIQUITOUS LANGUAGE · CANONICAL GLOSSARY</div>
      <h2>Terms agents must keep distinct</h2>
      {terms === null ? (
        <p>Console state has not loaded yet.</p>
      ) : terms.length === 0 ? (
        <p>No glossary terms recorded for this project.</p>
      ) : (
        terms.map((term) => (
          <article key={term.term_key} className="card" data-testid="glossary-term">
            <h3 className="kicker">
              {term.canonical_term}
              {term.bounded_context_key ? ` · ${term.bounded_context_key}` : ' · SHARED KERNEL'}
            </h3>
            <p>{term.definition}</p>
            <p className="mono">Status: {term.status}</p>
            {term.examples.length > 0 ? (
              <div>
                <p>Examples</p>
                <ul>
                  {term.examples.map((example) => (
                    <li key={example}>{example}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {term.forbidden_aliases.length > 0 ? (
              <p className="mono">Do not conflate with: {term.forbidden_aliases.join(', ')}</p>
            ) : null}
          </article>
        ))
      )}
    </section>
  );
}
