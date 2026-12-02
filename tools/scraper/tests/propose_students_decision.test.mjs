import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { decideStudentsProposal } from '../propose_students_update.mjs';

describe('decideStudentsProposal', () => {
  test('sin cambios materiales devuelve no_change', () => {
    const r = decideStudentsProposal({ hasProposal: false, classifications: [] });
    assert.equal(r.decision, 'no_change');
  });

  test('cambios válidos en estudiantes (todos auto_merge) aprueban auto_merge sin frenar por warnings informativos', () => {
    const r = decideStudentsProposal({
      hasProposal: true,
      classifications: [
        { path: 'estudiantes/examenes.md', decision: 'auto_merge', reason: 'Actualización de mesas de examen' },
        { path: 'estudiantes/horarios-atencion.md', decision: 'auto_merge', reason: 'Actualización de fecha' },
      ],
      noContentCount: 0,
    });
    assert.equal(r.decision, 'auto_merge');
  });

  test('un archivo marcado requires_review por error, encogimiento o contradicción frena la propuesta', () => {
    const r = decideStudentsProposal({
      hasProposal: true,
      classifications: [
        { path: 'estudiantes/examenes.md', decision: 'auto_merge', reason: 'ok' },
        { path: 'estudiantes/tramites-internos.md', decision: 'requires_review', reason: 'destructive_information_loss' },
      ],
      noContentCount: 0,
    });
    assert.equal(r.decision, 'requires_review');
    assert.match(r.reason, /estudiantes\/tramites-internos\.md/);
  });

  test('un tema procesado sin contenido útil frena la propuesta para revisión humana', () => {
    const r = decideStudentsProposal({
      hasProposal: true,
      classifications: [
        { path: 'estudiantes/examenes.md', decision: 'auto_merge', reason: 'ok' },
      ],
      noContentCount: 1,
    });
    assert.equal(r.decision, 'requires_review');
    assert.match(r.reason, /sin contenido útil/);
  });
});
