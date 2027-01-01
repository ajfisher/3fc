#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { authenticate, awsEnvironment, awsJson, scopedClient, verifyTable } from './finished-registration-correction.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const region = 'ap-southeast-2';
const accountId = '301691475109';
const digest = /^[a-f0-9]{64}$/;
const sha = /^[a-f0-9]{40}$/;
const tableIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const json = async path => JSON.parse(await readFile(path, 'utf8'));
class RetirementCommandError extends Error {}
function requireCheck(condition, failure) {
  if (!condition) throw new RetirementCommandError(failure);
}
function capture(command, args) {
  return execFileSync(command, args, { cwd: root, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
}
async function readManifest(manifestPath) {
  const manifest = await json(manifestPath);
  requireCheck(['qa', 'prod'].includes(manifest?.stage) && typeof manifest.profile === 'string' &&
    /^[\w.-]{1,128}$/.test(manifest.profile) && tableIdPattern.test(manifest.tableId) &&
    /^[1-9][0-9]*$/.test(manifest.deployment?.runId) && typeof manifest.deployment.apiCoreManifest === 'string' &&
    typeof manifest.deployment.historyManifest === 'string', 'invalid_manifest');
  return manifest;
}

async function verifyDeployment({ stage, deployment }, credentials) {
  const [api, history] = await Promise.all([json(deployment.apiCoreManifest), json(deployment.historyManifest)]);
  const head = api?.gitCommit;
  const table = '3fc-' + stage + '-app';
  requireCheck(sha.test(head) && api.service === 'api-core' && api.env === stage && api.region === region &&
    api.functionFingerprint?.apiWriterSha === head && api.packageCodeSha256 === api.functionFingerprint.codeSha256 &&
    history.gitCommit === head && history.service === 'player-history' && history.env === stage &&
    history.accountId === accountId && history.region === region && history.tableName === table &&
    history.processingEnabled === 'true', 'invalid_deployment_manifest');
  const run = JSON.parse(capture('gh', ['api', 'repos/ajfisher/3fc/actions/runs/' + deployment.runId]));
  requireCheck(run.repository?.full_name === 'ajfisher/3fc' && run.head_sha === head && run.status === 'completed' && run.conclusion === 'success' &&
    (stage === 'prod' ? run.name === 'Deploy Production' && run.head_branch === 'main' : run.name === 'Deploy QA'), 'release_not_verified');
  requireCheck(capture('git', ['status', '--porcelain']).trim() === '', 'reviewed_checkout_required');
  capture('git', ['diff', '--exit-code', head, 'HEAD', '--']);

  const env = { ...awsEnvironment(), AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey, AWS_SESSION_TOKEN: credentials.sessionToken };
  const inspect = service => awsJson(['lambda', 'get-function-configuration', '--function-name', '3fc-' + stage + '-' + service,
    '--endpoint-url', 'https://lambda.' + region + '.amazonaws.com', '--query',
    '{arn:FunctionArn,code:CodeSha256,revision:RevisionId,state:State,update:LastUpdateStatus,table:Environment.Variables.DYNAMODB_TABLE,head:Environment.Variables.API_WRITER_SHA,processing:Environment.Variables.HISTORY_PROCESSING_ENABLED}'],
    env, 'Could not verify the live retirement-compatible writer.');
  const liveApi = inspect('api-core'), liveWorker = inspect('player-history-worker');
  const worker = history.snapshot?.functions?.worker;
  for (const [live, manifest, name] of [[liveApi, api.functionFingerprint, 'api-core'], [liveWorker, worker, 'player-history-worker']]) {
    requireCheck(live?.arn === 'arn:aws:lambda:' + region + ':' + accountId + ':function:3fc-' + stage + '-' + name &&
      live.state === 'Active' && live.update === 'Successful' && live.table === table &&
      live.code === manifest?.codeSha256 && live.revision === manifest?.revisionId, 'writer_fingerprint_changed');
  }
  requireCheck(liveApi.head === head && liveWorker.processing === 'true', 'writer_fingerprint_changed');
}

async function main([operation, mode, file, approved, ...extra]) {
  requireCheck(['archive', 'profile'].includes(mode) && file && !extra.length &&
    ((operation === 'preview' && approved === undefined) || (operation === 'apply' && digest.test(approved))),
  'Usage: corrected-profile-retirement.mjs preview|apply archive|profile <manifest> [<fingerprint>]');
  const manifest = await readManifest(file);
  const { CorrectedProfileRetirement, CorrectedProfileRetirementError, validateCorrectedProfileScope } =
    await import('../api/dist/data/corrected-profile-retirement.js');
  const { FinishedRegistrationCorrectionError } = await import('../api/dist/data/finished-registration-correction.js');
  const { PlayerIdentityError } = await import('../api/dist/data/player-identity-error.js');
  const { CorrectedProfileArchiveError } = await import('../api/dist/data/corrected-profile-archive.js');
  try {
    const scope = validateCorrectedProfileScope(manifest.stage, manifest);
    const { credentials } = authenticate(manifest.profile);
    await verifyDeployment(manifest, credentials);
    const client = new DynamoDBClient({ region, credentials, maxAttempts: 2, endpoint: 'https://dynamodb.' + region + '.amazonaws.com' });
    try {
      const table = await verifyTable(client, manifest.stage, manifest.tableId);
      const retirement = new CorrectedProfileRetirement(scopedClient(client, table, operation, mode === 'profile'),
        table, '3fc-' + manifest.stage + '-app');
      const result = operation === 'preview' ? await retirement.preview(scope, mode) : await retirement.apply(scope, mode, approved);
      console.log(JSON.stringify(result, null, 2));
    } finally {
      client.destroy();
    }
  } catch (error) {
    if (error instanceof CorrectedProfileRetirementError || error instanceof FinishedRegistrationCorrectionError ||
        error instanceof PlayerIdentityError) requireCheck(false, error.code);
    if (typeof CorrectedProfileArchiveError === 'function' && error instanceof CorrectedProfileArchiveError)
      requireCheck(false, 'archive_evidence_unavailable');
    throw error;
  }
}
main(process.argv.slice(2)).catch(error => {
  process.stderr.write((error instanceof RetirementCommandError ? error.message : 'The retirement command could not finish.') + '\n');
  process.exitCode = 1;
});
