import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Documents } from '../plugins/documents/dist/index.js';
import { Annotations, projectDocumentNote, projectTableNote, projectFigureNote, projectMediaNote, describeAnchor } from '../plugins/annotations/dist/index.js';

test('explicit reply outputs resolve in their owner; retries and archives preserve exact links', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-answer-links-'));
  try {
    const documents = new Documents(root);
    let draft = await documents.open('question.md', 'browser:test');
    draft = await documents.edit(draft.id, 1, [{ from: 0, to: 0, insert: 'Why this row?' }], 'question', 'browser:test');
    const ref = { id: 'a'.repeat(64), version: 'b'.repeat(64) }, output = { id: 'c'.repeat(64), version: 'd'.repeat(64) };
    let resolves = 0;
    const annotations = new Annotations(root, { documents, tables: { anchor: async () => ({ kind: 'table', resource: ref, namespace: 'rows', entityKey: 'id', rows: [{ id: '001' }] }) }, files: { resolve: async r => { resolves++; if (r.version !== output.version) throw Object.assign(new Error('Wrong version'), { kind: 'stale' }); } } });
    const thread = await annotations.create({ annotationId: 'question', expectedVersion: 0, changeId: 'ask', anchor: { kind: 'table', resource: ref, entities: ['001'] }, draft: { documentId: draft.id, version: draft.version } }, 'browser:test');
    const input = { annotationId: 'question', expectedVersion: 1, changeId: 'answer', replyTo: thread.messages[0].id, draft: { documentId: draft.id, version: draft.version }, resources: [output] };
    await assert.rejects(annotations.reply({ ...input, resources: [{ ...output, version: 'e'.repeat(64) }] }, 'agent:test'), e => e.kind === 'stale');
    assert.equal((await annotations.read('question')).version, 1);
    const answered = await annotations.reply(input, 'agent:test');
    assert.deepEqual(answered.messages[1].resources, [output]);
    assert.deepEqual(answered.anchor, thread.anchor);
    await annotations.reply(input, 'agent:test');
    assert.equal(resolves, 2); // One refused resolution, one write; retry reads its receipt.
    assert.equal((await annotations.read('question')).messages.length, 2);
    await assert.rejects(annotations.reply({ ...input, resources: [] }, 'agent:test'), e => e.kind === 'conflict');
    const bad = await annotations.state(); bad[0].messages[1].resources[0].version = '../outside';
    await assert.rejects(annotations.prepareRestore(bad), e => e.kind === 'invalid');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('owner-frozen UTF-16 feedback, conditional explicit replies and bounded retention', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-annotations-'));
  try {
    const documents = new Documents(root);
    let source = await documents.open('source.md', 'human');
    source = await documents.edit(source.id, 1, [{ from: 0, to: 0, insert: 'a🧬b' }], 'init', 'human');
    let draft = await documents.open('feedback.md', 'human');
    draft = await documents.edit(draft.id, 1, [{ from: 0, to: 0, insert: 'explain this' }], 'init', 'human');
    const annotations = new Annotations(root, { documents }, { maxThreads: 1, maxMessages: 2 });
    const input = { annotationId: 'feedback', changeId: 'create', expectedVersion: 0, anchor: { kind: 'document', documentId: source.id, version: source.version, from: 1, to: 3 }, draft: { documentId: draft.id, version: draft.version } };
    await assert.rejects(annotations.create({ ...input, anchor: { ...input.anchor, from: 2 } }, 'human'), e => e.kind === 'invalid');
    const first = await annotations.create(input, 'human');
    assert.deepEqual(await annotations.create(input, 'human'), first);
    assert.equal(first.source.text, '🧬');
    await documents.edit(source.id, source.version, [{ from: 1, to: 3, insert: 'changed' }], 'later', 'human');
    const read = await annotations.read('feedback');
    assert.equal(read.source.text, '🧬'); assert.equal(read.sourceStatus.state, 'version-differs');
    await assert.rejects(annotations.create({ ...input, annotationId: 'over' }, 'human'), e => e.kind === 'limit');
    const reply = await annotations.reply({ annotationId: 'feedback', changeId: 'reply', expectedVersion: 1, replyTo: first.messages[0].id, draft: { documentId: source.id, version: 3 } }, 'agent');
    assert.equal(reply.messages[1].replyTo, first.messages[0].id); assert.equal(reply.messages[1].author, 'agent');
    await assert.rejects(annotations.reply({ annotationId: 'feedback', changeId: 'over', expectedVersion: 2, replyTo: first.messages[0].id, draft: { documentId: draft.id, version: 2 } }, 'agent'), e => e.kind === 'limit');
    assert.equal((await annotations.read('feedback')).version, 2);
    const archived = await annotations.state();
    const malformed = structuredClone(archived);
    malformed[0].messages[1].replyTo = 'absent-message';
    const restoredRoot = await fs.mkdtemp(path.join(tmpdir(), 'rho-annotations-restore-'));
    try {
      const target = new Annotations(restoredRoot, { documents });
      await assert.rejects(target.restore(malformed), e => e.kind === 'invalid');
      assert.deepEqual(await target.state(), []);
      assert.equal((await target.restore(archived))[0].state, 'available');
      assert.deepEqual(await target.state(), archived);
    } finally { await fs.rm(restoredRoot, { recursive: true, force: true }); }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('sticky notes v2: draftless text, read receipts, handoff/resolve, extended anchors and cross-version projection', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-sticky-v2-'));
  try {
    const documents = new Documents(root);
    let script = await documents.open('scripts/analyze.R', 'browser:local');
    script = await documents.edit(script.id, 1, [{ from: 0, to: 0, insert: 'line1 <- 1\nline2 <- 2\nline3 <- 3\n' }], 'init', 'browser:local');

    const refV1 = { id: '1'.repeat(64), version: '2'.repeat(64) };
    const refV2 = { id: '1'.repeat(64), version: '3'.repeat(64) };
    const rowsV1 = [
      { GENE: 'MKI67', LOG2FC: -0.94, P_ADJ: 0.0011 },
      { GENE: 'HLA-DRA', LOG2FC: -1.28, P_ADJ: 0.00044 },
    ];
    const rowsV2 = [
      { GENE: 'MKI67', LOG2FC: -0.91, P_ADJ: 0.0012 },
      { GENE: 'HLA-DRA', LOG2FC: -1.28, P_ADJ: 0.00044 },
    ];
    const tables = {
      anchor: async () => ({ kind: 'table', resource: refV1, path: 'data/de.csv', namespace: 'genes', entityKey: 'GENE', rows: rowsV1 }),
      rows: async () => ({ resource: { ...refV1, path: 'data/de.csv' }, rows: rowsV1, columns: [{ name: 'GENE', type: 'string' }, { name: 'LOG2FC', type: 'number' }, { name: 'P_ADJ', type: 'number' }], entityKey: 'GENE', namespace: 'genes' }),
    };
    const files = { resolve: async (r) => ({ ...r, path: r.id === refV1.id ? 'data/de.csv' : 'results/volcano.png' }) };
    const annotations = new Annotations(root, { documents, tables, files });

    // 1. Draftless document note captures lines + quote automatically and projects cleanly after edits above it.
    const docNote = await annotations.create({
      annotationId: 'note-doc-1',
      expectedVersion: 0,
      changeId: 'c1',
      kind: 'question',
      text: 'Check line 2 threshold',
      anchor: { kind: 'document', documentId: script.id, version: script.version, from: 11, to: 21 },
    }, 'browser:local');
    assert.deepEqual(docNote.anchor.lines, [2, 2]);
    assert.equal(docNote.anchor.quote.exact, 'line2 <- 2');
    assert.equal(docNote.messages[0].draft.source.kind, 'inline');

    const projMoved = projectDocumentNote(docNote, 'header <- 0\n\nline1 <- 1\nline2 <- 2\nline3 <- 3\n', script.version + 1);
    assert.equal(projMoved.state, 'relocated');
    assert.deepEqual(projMoved.lines, [4, 4]);

    // 2. Column-anchored Agent explanation note + row-anchored human note with handoff & automatic Agent read receipt.
    const colNote = await annotations.create({
      annotationId: 'note-col-1',
      expectedVersion: 0,
      changeId: 'c2',
      kind: 'explanation',
      text: 'Filter out p_adj >= 0.05 first.',
      anchor: { kind: 'table', resource: refV1, target: 'columns', columns: ['P_ADJ'] },
    }, 'agent:claude');
    assert.equal(describeAnchor(colNote), 'Column P_ADJ');

    const rowNote = await annotations.create({
      annotationId: 'note-rows-1',
      expectedVersion: 0,
      changeId: 'c3',
      kind: 'question',
      text: '这两个下调会不会是批次效应？',
      anchor: { kind: 'table', resource: refV1, target: 'rows', entities: ['MKI67', 'HLA-DRA'] },
    }, 'browser:local');
    const handed = await annotations.update({
      annotationId: 'note-rows-1',
      expectedVersion: 1,
      changeId: 'u1',
      handoff: { targetConversationId: null },
    }, 'browser:local');
    assert.ok(handed.handoff?.requestedAt);
    assert.equal(handed.reads.length, 0);

    // Agent calls annotation.read -> automatic read receipt recorded!
    const readByAgent = await annotations.read('note-rows-1', 'agent:claude');
    assert.equal(readByAgent.reads.length, 1);
    assert.equal(readByAgent.reads[0].principal, 'agent:claude');
    assert.equal(readByAgent.reads[0].versionRead, 2);

    // Cross-version table projection reports exact diff on MKI67 LOG2FC (-0.94 -> -0.91).
    const projTable = projectTableNote(readByAgent, {
      resource: refV2,
      path: 'data/de.csv',
      columns: ['GENE', 'LOG2FC', 'P_ADJ'],
      rows: rowsV2,
      entityKey: 'GENE',
    });
    assert.equal(projTable.applies, true);
    assert.equal(projTable.state, 'projected');
    assert.deepEqual(projTable.matchedEntities, ['MKI67', 'HLA-DRA']);
    assert.ok(projTable.valueDiffs.some(d => d.rowLabel === 'MKI67' && d.column === 'LOG2FC' && d.before === -0.94 && d.after === -0.91));

    // Agent replies draftlessly, then person resolves the note.
    const replied = await annotations.reply({
      annotationId: 'note-rows-1',
      expectedVersion: 2,
      changeId: 'r1',
      replyTo: rowNote.messages[0].id,
      text: 'Checked PCA by batch — MKI67 tracks proliferation rather than batch.',
    }, 'agent:claude');
    assert.equal(replied.messages.length, 2);

    const resolved = await annotations.update({
      annotationId: 'note-rows-1',
      expectedVersion: 3,
      changeId: 'u2',
      status: 'resolved',
      pinned: false,
    }, 'browser:local');
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.pinned, false);

    // 3. Figure & Media anchors project cleanly.
    const figNote = await annotations.create({
      annotationId: 'note-fig-1',
      expectedVersion: 0,
      changeId: 'c4',
      text: 'Inspect outlier cluster',
      anchor: { kind: 'figure', figure: { path: 'results/volcano.png', sha256: '4'.repeat(64) }, layer: 0, marks: ['0:12', '0:19'], entities: { keyColumn: 'GENE', values: ['MKI67', 'HLA-DRA'] }, bbox: { x: 0.2, y: 0.3, width: 0.1, height: 0.1 } },
    }, 'browser:local');
    assert.equal(projectFigureNote(figNote, { path: 'another.png', sha256: '4'.repeat(64) }).applies, false);
    const figProj = projectFigureNote(figNote, {
      path: 'results/volcano.png',
      sha256: '5'.repeat(64),
      marksByEntity: new Map([['MKI67', ['0:5']], ['HLA-DRA', ['0:8']]]),
    });
    assert.equal(figProj.state, 'projected');
    assert.deepEqual(figProj.marks, ['0:5', '0:8']);

    const imgRef = { id: '9'.repeat(64), version: '8'.repeat(64) };
    const mediaNote = await annotations.create({
      annotationId: 'note-media-1',
      expectedVersion: 0,
      changeId: 'c5',
      text: 'Label overlaps axis',
      anchor: { kind: 'media', resource: imgRef, region: { x: 0.15, y: 0.72, width: 0.2, height: 0.12 } },
    }, 'browser:local');
    const mediaProj = projectMediaNote(mediaNote, { resource: { id: imgRef.id, version: '7'.repeat(64) }, path: 'results/volcano.png' });
    assert.equal(mediaProj?.state, 'projected');

    // Cold zero-wakeup summary & thread reader preserve full relative path, resource version, expectedVersion & replyTo.
    const { readOpenAnnotationSummaries, readAnnotationThreadCold } = await import('../plugins/annotations/dist/index.js');
    const summaries = await readOpenAnnotationSummaries(root);
    const tableSummary = summaries.find(s => s.annotationId === 'note-rows-1' || s.anchorKind === 'table');
    assert.ok(tableSummary, `expected table open annotation summary in ${JSON.stringify(summaries)}`);
    assert.ok(tableSummary.path?.includes('/'), `expected project-relative path with directory, got ${tableSummary.path}`);
    assert.ok(tableSummary.anchorSummary.includes(tableSummary.path), `anchorSummary must preserve relative path: ${tableSummary.anchorSummary}`);
    assert.ok(tableSummary.resource?.id && tableSummary.resource?.version, 'summary preserves bound resource id & version');
    assert.ok(typeof tableSummary.version === 'number' && tableSummary.version >= 1);
    assert.ok(typeof tableSummary.replyTo === 'string' && tableSummary.replyTo.length === 64);

    const coldThread = await readAnnotationThreadCold(root, tableSummary.annotationId);
    assert.ok(coldThread);
    assert.equal(coldThread.annotationId, tableSummary.annotationId);
    assert.equal(coldThread.resource?.version, tableSummary.resource?.version);
    assert.ok(coldThread.messages.length >= 1);

    // 4. Format-3 restore round-trip validates update-bumped versions, column table, figure & media anchors.
    const savedAll = await annotations.state();
    const targetDir = await fs.mkdtemp(path.join(tmpdir(), 'rho-ann-restore-'));
    try {
      const targetAnn = new Annotations(targetDir, {});
      const prepared = await targetAnn.prepareRestore(savedAll);
      assert.equal(prepared.report.length, savedAll.length);
      assert.ok(prepared.report.every(r => r.state === 'available'));
      await targetAnn.commitRestore(prepared);
      assert.equal((await targetAnn.state()).length, savedAll.length);
    } finally {
      await fs.rm(targetDir, { recursive: true, force: true });
    }

    // 5. Reassigning a handed-off thread (epoch >= 2) enforces mandatory handoffEpoch for agent:* replies.
    const reopened = await annotations.update({
      annotationId: 'note-rows-1',
      expectedVersion: resolved.version,
      changeId: 'u3-reopen',
      status: 'open',
    }, 'browser:local');
    assert.equal(reopened.handoff?.epoch, 2);
    await assert.rejects(
      annotations.reply({
        annotationId: 'note-rows-1',
        expectedVersion: reopened.version,
        changeId: 'r-agent-no-epoch',
        text: 'Bypass attempt without handoffEpoch',
      }, 'agent:claude'),
      e => e.kind === 'stale' && e.details?.reason === 'stale_handoff_epoch' && e.details?.currentHandoffEpoch === 2,
    );
    const fencedReply = await annotations.reply({
      annotationId: 'note-rows-1',
      expectedVersion: reopened.version,
      handoffEpoch: 2,
      changeId: 'r-agent-with-epoch',
      text: 'Verified with epoch 2.',
    }, 'agent:claude');
    assert.equal(fencedReply.messages.length, 3);
    assert.equal(fencedReply.status, 'open');

    // 6. Human-authored review notes cannot be unilaterally closed by agent:* callers:
    // - annotation.update({ status: "resolved" }) by agent:* rejects naming annotation.reply;
    // - annotation.reply({ resolve: true }) by agent:* records the reply while keeping status="open" (resolutionDeferredToReviewer=true);
    // - agent-authored notes can still be resolved by agent:*, and the person can resolve their own review note.
    await assert.rejects(
      annotations.update({
        annotationId: 'note-rows-1',
        expectedVersion: fencedReply.version,
        changeId: 'u-agent-illegal-resolve',
        status: 'resolved',
      }, 'agent:claude'),
      e => e.kind === 'unauthorized' && /annotation\.reply/.test(e.message),
    );
    const deferredResolveReply = await annotations.reply({
      annotationId: 'note-rows-1',
      expectedVersion: fencedReply.version,
      handoffEpoch: 2,
      changeId: 'r-agent-resolve-1step',
      text: 'Submitted revision; awaiting human verification.',
      resolve: true,
    }, 'agent:claude');
    assert.equal(deferredResolveReply.status, 'open');
    assert.equal(deferredResolveReply.resolutionDeferredToReviewer, true);
    assert.equal(deferredResolveReply.messages.length, 4);
    const idempotentDeferred = await annotations.reply({
      annotationId: 'note-rows-1',
      expectedVersion: fencedReply.version,
      handoffEpoch: 2,
      changeId: 'r-agent-resolve-1step',
      text: 'Submitted revision; awaiting human verification.',
      resolve: true,
    }, 'agent:claude');
    assert.equal(idempotentDeferred.version, deferredResolveReply.version);
    assert.equal(idempotentDeferred.status, 'open');
    assert.equal(idempotentDeferred.resolutionDeferredToReviewer, true);

    const agentOwnResolved = await annotations.reply({
      annotationId: 'note-col-1',
      expectedVersion: colNote.version,
      changeId: 'r-agent-own-resolve',
      text: 'Self-authored note verified and closed.',
      resolve: true,
    }, 'agent:claude');
    assert.equal(agentOwnResolved.status, 'resolved');

    const humanResolvedAfterReply = await annotations.update({
      annotationId: 'note-rows-1',
      expectedVersion: deferredResolveReply.version,
      changeId: 'u-human-resolve-final',
      status: 'resolved',
    }, 'browser:local', true);
    assert.equal(humanResolvedAfterReply.status, 'resolved');

    // 7. Agentic freeform intent (set via update, clear via null, backfill via reply) + explicit handoff target channel metadata.
    const targetedHandoff = await annotations.update({
      annotationId: 'note-doc-1',
      expectedVersion: docNote.version,
      changeId: 'u-target-ext',
      intent: '核实第二行过滤阈值',
      handoff: {
        targetConversationId: null,
        targetChannel: 'external-agent',
        targetLabel: 'External Claude Code (MCP)',
        targetPrincipal: 'agent:claude-mcp',
      },
    }, 'browser:local');
    assert.equal(targetedHandoff.intent, '核实第二行过滤阈值');
    assert.equal(targetedHandoff.handoff.targetChannel, 'external-agent');
    assert.equal(targetedHandoff.handoff.targetLabel, 'External Claude Code (MCP)');
    assert.equal(targetedHandoff.handoff.targetPrincipal, 'agent:claude-mcp');

    const summaryAfterTarget = (await readOpenAnnotationSummaries(root)).find(s => s.annotationId === 'note-doc-1');
    assert.equal(summaryAfterTarget?.intent, '核实第二行过滤阈值');
    assert.deepEqual(summaryAfterTarget?.handoffTarget, {
      channel: 'external-agent',
      label: 'External Claude Code (MCP)',
      principal: 'agent:claude-mcp',
      conversationId: null,
    });

    const clearedIntent = await annotations.update({
      annotationId: 'note-doc-1',
      expectedVersion: targetedHandoff.version,
      changeId: 'u-clear-intent',
      intent: null,
    }, 'browser:local');
    assert.equal(clearedIntent.intent, undefined);

    const replyBackfill = await annotations.reply({
      annotationId: 'note-doc-1',
      expectedVersion: clearedIntent.version,
      handoffEpoch: targetedHandoff.handoff.epoch,
      changeId: 'r-intent-backfill',
      text: 'Confirmed threshold matches per-group n >= 3.',
      intent: '确认每组最小样本过滤阈值',
    }, 'agent:claude-mcp');
    assert.equal(replyBackfill.intent, '确认每组最小样本过滤阈值');
    const coldAfterReply = await readAnnotationThreadCold(root, 'note-doc-1');
    assert.equal(coldAfterReply?.intent, '确认每组最小样本过滤阈值');
    assert.equal(coldAfterReply?.handoffTarget?.channel, 'external-agent');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
