export interface SpellcheckerSession {
  setSpellCheckerLanguages(languages: readonly string[]): void;
}

export interface SpellcheckerApplication {
  on(
    event: "session-created",
    listener: (session: SpellcheckerSession) => void,
  ): unknown;
}

export function installSpellcheckerSessionGuard(
  application: SpellcheckerApplication,
): void {
  application.on("session-created", (session) => {
    // Disabling spell checking alone still lets Chromium download dictionaries.
    session.setSpellCheckerLanguages([]);
  });
}
