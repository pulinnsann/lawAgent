import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppStore } from '../src/core/storage';
import { ContractService } from '../src/core/service';
import { ResourceScheduler } from '../src/core/resource-scheduler';
import type { ContractDraft, AuthoringCaseView } from '../src/shared/generation';

function draft(): ContractDraft {
  const id = randomUUID();
  return { id, title: '合成服务合同', language: 'zh', createdAt: new Date().toISOString(), modelId: 'synthetic', request: { requestId: id, description: '仅用于工程验证的合成服务采购交易，由法务核对各项安排。', language: 'zh', contractType: 'service', ourPartyRole: 'service_recipient' }, clauses: [{ heading: '服务事项', paragraphs: ['服务事项须由双方书面确认。'] }], missingInformation: [], warnings: ['合成工程资料，不是法律意见。'], inputTokens: null, outputTokens: null };
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function fixture(resources?: ResourceScheduler) {
  const dir = await mkdtemp(join(tmpdir(), 'law-draft-lifecycle-'));
  const store = await AppStore.open(dir), service = new ContractService(store, dir, undefined, undefined, undefined, resources ? { resourceScheduler: resources } : {});
  return { dir, store, service, close: async () => { await service.close(); await rm(dir, { recursive: true, force: true }); } };
}
const remove = (service: ContractService, draftId: string) => service.runWorkspaceCommand({ action: 'generation.drafts.delete', payload: { draftId } });
const restore = (service: ContractService, draftId: string) => service.runWorkspaceCommand({ action: 'generation.drafts.restore', payload: { draftId } });

test('deleting only the selected generated draft survives restart, remains reversible and cannot replay generation', async () => {
  const f = await fixture(); let store = f.store, service = f.service;
  try {
    const selected = draft(), other = draft(); await store.saveContractDraft(selected); await store.saveContractDraft(other);
    const before = store.rows('SELECT * FROM contract_drafts ORDER BY id');
    assert.deepEqual(await remove(service, selected.id), { draftId: selected.id, deleted: true });
    assert.deepEqual(service.listContractDrafts().map(value => value.id), [other.id]);
    assert.throws(() => service.getContractDraft(selected.id), /已删除/);
    assert.deepEqual(store.getContractDraft(selected.id), selected);
    assert.deepEqual(store.rows('SELECT * FROM contract_drafts ORDER BY id'), before);
    await assert.rejects(service.generateContract(selected.request, null), /已删除/);
    assert.equal(store.rows("SELECT COUNT(*) n FROM audit_events WHERE entity_type='workspace_asset.model_runtime_run'")[0].n, 0);
    await remove(service, selected.id);
    assert.equal(store.rows("SELECT COUNT(*) n FROM audit_events WHERE entity_type='contract_draft' AND entity_id=?", [selected.id])[0].n, 1);
    await service.close(); store = await AppStore.open(f.dir); service = new ContractService(store, f.dir);
    assert.throws(() => service.getContractDraft(selected.id), /已删除/);
    assert.deepEqual(await restore(service, selected.id), selected);
    assert.deepEqual(await service.generateContract(selected.request, null), selected);
    assert.equal(service.listContractDrafts().length, 2);
    await restore(service, selected.id);
    assert.deepEqual(store.rows("SELECT action FROM audit_events WHERE entity_type='contract_draft' AND entity_id=? ORDER BY rowid", [selected.id]).map(value => value.action), ['deleted', 'restored']);
    assert.throws(() => store.rows('DELETE FROM contract_drafts WHERE id=?', [selected.id]), /immutable/);
    assert.deepEqual(store.rows('PRAGMA foreign_key_check'), []);
  } finally { await service.close(); await rm(f.dir, { recursive: true, force: true }); }
});

test('draft removal preserves linked authoring originals, export provenance and saved files', async () => {
  const f = await fixture();
  try {
    const value = draft(); await f.store.saveContractDraft(value);
    const view = await f.service.runWorkspaceCommand({ action: 'library.authoring.prepareDescription', payload: { draftId: value.id, actorLabel: '测试法务' } }) as AuthoringCaseView;
    const artifact = f.store.getDocumentArtifact(view.document.id), bytes = await readFile(join(f.dir, artifact.artifactUri));
    await f.store.transaction(() => { f.store.rows('INSERT INTO contract_draft_exports(id,draft_id,document_version_id,file_sha256,created_at) VALUES(?,?,?,?,?)', [randomUUID(), value.id, view.document.id, artifact.sha256, new Date().toISOString()]); });
    const provenance = f.store.rows('SELECT * FROM contract_draft_exports');
    await remove(f.service, value.id);
    assert.deepEqual(f.store.rows('SELECT * FROM contract_draft_exports'), provenance);
    assert.deepEqual(f.service.getDocument(view.document.id), view.document);
    assert.deepEqual(await readFile(join(f.dir, artifact.artifactUri)), bytes);
    assert.deepEqual(await f.service.runWorkspaceCommand({ action: 'library.authoring.get', payload: { id: view.asset.id } }), view);
    await assert.rejects(f.service.runWorkspaceCommand({ action: 'library.authoring.prepareDescription', payload: { draftId: value.id, actorLabel: '测试法务' } }), /已删除/);
    await assert.rejects(f.service.exportContractDraft({ draftId: value.id, filePath: join(f.dir, 'late-export.docx') }), /已删除/);
    await restore(f.service, value.id);
    assert.deepEqual(await f.service.runWorkspaceCommand({ action: 'library.authoring.prepareDescription', payload: { draftId: value.id, actorLabel: '测试法务' } }), view);
    assert.deepEqual(f.store.rows('PRAGMA foreign_key_check'), []);
  } finally { await f.close(); }
});

test('lifecycle commands reject malformed input and foreign workspace IDs without changing visibility', async () => {
  const f = await fixture();
  try {
    const value = draft(); await f.store.saveContractDraft(value);
    const foreign = draft(), workspace = randomUUID();
    await f.store.transaction(() => {
      f.store.rows('INSERT INTO workspaces(id,name,created_at,updated_at) VALUES(?,?,?,?)', [workspace, '其他合成工作空间', foreign.createdAt, foreign.createdAt]);
      f.store.rows('INSERT INTO contract_drafts(id,workspace_id,title,language,model_id,request_json,content_json,created_at) VALUES(?,?,?,?,?,?,?,?)', [foreign.id, workspace, foreign.title, foreign.language, foreign.modelId, JSON.stringify(foreign.request), JSON.stringify(foreign), foreign.createdAt]);
    });
    for (const action of ['generation.drafts.delete', 'generation.drafts.restore']) {
      for (const payload of [null, {}, { draftId: 'not-a-uuid' }, { draftId: value.id, path: '/arbitrary' }, { draftId: 123 }]) await assert.rejects(f.service.runWorkspaceCommand({ action, payload }), /有效/);
      await assert.rejects(f.service.runWorkspaceCommand({ action, payload: { draftId: foreign.id } }), /不属于/);
      await assert.rejects(f.service.runWorkspaceCommand({ action, payload: { draftId: randomUUID() } }), /不存在/);
    }
    assert.deepEqual(f.service.listContractDrafts().map(value => value.id), [value.id]);
    assert.equal(f.store.rows("SELECT COUNT(*) n FROM audit_events WHERE entity_type='contract_draft'")[0].n, 0);
  } finally { await f.close(); }
});

test('draft visibility is resolved before the history limit and the newest event controls restoration', async () => {
  const f = await fixture();
  try {
    const values = Array.from({ length: 101 }, () => draft());
    await f.store.transaction(() => {
      values.forEach((value, index) => {
        value.createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
        f.store.rows('INSERT INTO contract_drafts(id,workspace_id,title,language,model_id,request_json,content_json,created_at) VALUES(?,?,?,?,?,?,?,?)', [value.id, f.store.workspaceId, value.title, value.language, value.modelId, JSON.stringify(value.request), JSON.stringify(value), value.createdAt]);
        if (index) f.store.rows('INSERT INTO audit_events(id,workspace_id,entity_type,entity_id,action,actor_kind,actor_label,detail_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)', [randomUUID(), f.store.workspaceId, 'contract_draft', value.id, 'deleted', 'user', '法务', JSON.stringify({ draftId: value.id, deleted: true }), value.createdAt]);
      });
    });
    assert.deepEqual(f.service.listContractDrafts().map(value => value.id), [values[0].id]);
    await restore(f.service, values[100].id); await remove(f.service, values[100].id); await restore(f.service, values[100].id);
    assert.deepEqual(f.service.listContractDrafts().map(value => value.id), [values[100].id, values[0].id]);
  } finally { await f.close(); }
});

test('an admitted export blocks deletion until its resource lease has actually finished', async () => {
  const resources = new ResourceScheduler(), f = await fixture(resources);
  const lease = await resources.acquire({ id: randomUUID(), kind: 'heavy', operation: 'document_export' });
  try {
    const value = draft(); await f.store.saveContractDraft(value);
    await assert.rejects(remove(f.service, value.id), /等待/);
    assert.deepEqual(f.service.getContractDraft(value.id), value);
    lease.release(); assert.deepEqual(await remove(f.service, value.id), { draftId: value.id, deleted: true });
  } finally { lease.release(); await f.close(); }
});

test('an export admitted while deletion waits for a prior transaction is checked at the actual commit', async () => {
  const resources = new ResourceScheduler(), f = await fixture(resources), held = deferred(), release = deferred(), queued = deferred();
  let lease: Awaited<ReturnType<ResourceScheduler['acquire']>> | undefined;
  let prior: Promise<unknown> | undefined, removing: Promise<unknown> | undefined;
  try {
    const value = draft(); await f.store.saveContractDraft(value);
    const flush = f.store.flush.bind(f.store); let first = true;
    f.store.flush = async () => { if (first) { first = false; held.resolve(); await release.promise; } await flush(); };
    prior = f.store.transaction(() => {}); await held.promise;
    const change = f.store.setContractDraftDeleted.bind(f.store);
    f.store.setContractDraftDeleted = (...args) => { queued.resolve(); return change(...args); };
    removing = remove(f.service, value.id); const rejected = assert.rejects(removing, /等待/); await queued.promise;
    lease = await resources.acquire({ id: randomUUID(), kind: 'heavy', operation: 'document_export' });
    release.resolve(); await prior; await rejected;
    assert.deepEqual(f.service.getContractDraft(value.id), value);
    assert.equal(f.store.isContractDraftDeleted(value.id), false);
  } finally { release.resolve(); lease?.release(); await prior?.catch(() => {}); await removing?.catch(() => {}); await f.close(); }
});

test('active generation and authoring preparation cannot race draft removal', async () => {
  const f = await fixture(), originalFetch = globalThis.fetch, generationReady = deferred(), releaseGeneration = deferred();
  const authoringReady = deferred(), releaseAuthoring = deferred();
  let generating: Promise<ContractDraft> | undefined, preparing: Promise<unknown> | undefined;
  try {
    const value = draft(); await f.store.saveContractDraft(value);
    await f.service.saveConfig({ name: '合成接口', baseUrl: 'https://example.invalid/v1', model: 'synthetic', responseFormat: 'json_schema', tokenParameter: 'max_tokens', maxOutputTokens: 4096, contextWindowTokens: 64000, timeoutSeconds: 10 });
    globalThis.fetch = async () => { generationReady.resolve(); await releaseGeneration.promise; return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: '新的合成草稿', clauses: [{ heading: '测试事项', paragraphs: ['双方书面确认服务事项。'] }], missingInformation: [], warnings: ['合成工程资料。'] }) } }] }), { headers: { 'content-type': 'application/json' } }); };
    generating = f.service.generateContract(draft().request, null); await generationReady.promise;
    await assert.rejects(remove(f.service, value.id), /等待/);
    releaseGeneration.resolve(); await generating;
    const importDerived = f.service.importDerivedBytes.bind(f.service);
    f.service.importDerivedBytes = async input => { authoringReady.resolve(); await releaseAuthoring.promise; return importDerived(input); };
    preparing = f.service.runWorkspaceCommand({ action: 'library.authoring.prepareDescription', payload: { draftId: value.id, actorLabel: '测试法务' } });
    await authoringReady.promise; await assert.rejects(remove(f.service, value.id), /等待/);
    assert.deepEqual(f.service.getContractDraft(value.id), value);
    releaseAuthoring.resolve(); await preparing;
    assert.deepEqual(await remove(f.service, value.id), { draftId: value.id, deleted: true });
  } finally { releaseGeneration.resolve(); releaseAuthoring.resolve(); await generating?.catch(() => {}); await preparing?.catch(() => {}); globalThis.fetch = originalFetch; await f.close(); }
});
