// Runs the language-neutral conformance vectors (core.vectors.json) against the reference engine.
// Any other implementation of cx.validity/0.1 must pass the same vectors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ValidityEngine, ValidityError } from './engine.mjs';

const suite = JSON.parse(readFileSync(new URL('./core.vectors.json', import.meta.url), 'utf8'));
const states = (e) => Object.fromEntries(Object.keys(e.claims).sort().map((id) => [id, e.claims[id].state]));

for (const v of suite.vectors) {
  test(v.id + ' [' + v.rule + ']: ' + v.description, () => {
    const e = new ValidityEngine();
    v.steps.forEach((s, i) => {
      const where = 'step ' + (i + 1) + ' ' + s.op + '(' + s.args.map((a) => JSON.stringify(a)).join(', ') + ')';
      const exp = s.expect || {};
      if (exp.rejected) {
        assert.throws(() => e[s.op](...s.args), (err) => err instanceof ValidityError && err.code === exp.rejected, where + ' must be rejected with ' + exp.rejected);
        return;
      }
      const entry = e[s.op](...s.args);
      if (exp.changes) assert.deepEqual(entry.changes, exp.changes, where + ': changes');
      if (exp.degraded) assert.deepEqual(entry.degraded, exp.degraded, where + ': degraded');
    });
    const f = v.final || {};
    for (const [id, st] of Object.entries(f.states || {})) assert.equal(e.state(id), st, 'state of ' + id);
    if (f.conflicts) assert.deepEqual(e.conflicts(), f.conflicts, 'conflicts');
    for (const [id, x] of Object.entries(f.support || {})) {
      const s = e.support(id);
      assert.equal(s.remaining, x.remaining, 'support(' + id + ').remaining');
      assert.deepEqual(s.justifications, x.justifications, 'support(' + id + ').justifications');
    }
    for (const [id, x] of Object.entries(f.dependencies || {})) assert.deepEqual(e.dependencies(id), x, 'dependencies(' + id + ')');
    for (const [id, x] of Object.entries(f.dependents || {})) assert.deepEqual(e.dependents(id), x, 'dependents(' + id + ')');
    for (const [id, x] of Object.entries(f.dependentsOfEvidence || {})) assert.deepEqual(e.dependentsOfEvidence(id), x, 'dependentsOfEvidence(' + id + ')');
    // Generic obligations of every vector: every step (applied or rejected) is in the history, and replaying it reproduces the same states.
    assert.equal(e.history.length, v.steps.length, 'history records every step');
    assert.deepEqual(states(ValidityEngine.replay(e.history)), states(e), 'replay reproduces the states');
  });
}
