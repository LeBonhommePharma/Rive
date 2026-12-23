/** What a rider sees when the page itself fails. Says nothing about the error: that belongs in the console. */
export function CrashNotice({ onRetry }: { onRetry: () => void }) {
  return (
    <main className="grid min-h-[100dvh] place-items-center bg-paper p-6 text-ink">
      <section className="glass w-full max-w-sm rounded-[24px] p-6" role="alert">
        <h1 className="text-2xl font-bold tracking-tight">Rive s’est arrêté.</h1>
        <p className="mt-3 text-sm text-muted">
          Un problème inattendu empêche d’afficher cette page. Tu peux réessayer, ou ouvrir l’atlas complet.
        </p>
        <button type="button" className="rive-aller mt-5" onClick={onRetry}>Réessayer</button>
        <a className="atlas-link" href="/Transit/index.html">Ouvrir l’atlas complet</a>
      </section>
    </main>
  );
}
