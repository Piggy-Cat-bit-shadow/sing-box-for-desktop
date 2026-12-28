import assert from "node:assert/strict";
import test from "node:test";

import {
  installSpellcheckerSessionGuard,
  type SpellcheckerApplication,
  type SpellcheckerSession,
} from "./spellchecker";

test("a created session disables spellchecker dictionary downloads", () => {
  let listener: ((session: SpellcheckerSession) => void) | undefined;
  const application: SpellcheckerApplication = {
    on(event, candidate) {
      assert.equal(event, "session-created");
      listener = candidate;
    },
  };
  installSpellcheckerSessionGuard(application);
  assert.ok(listener);

  const languageCalls: (readonly string[])[] = [];
  const created: SpellcheckerSession = {
    setSpellCheckerLanguages(languages) {
      languageCalls.push(languages);
    },
  };
  listener(created);

  assert.deepEqual(languageCalls, [[]]);
});
