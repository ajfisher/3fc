#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const service = 'player-history-cleanup';
const scheduleByEnvironment = { qa: 'rate(6 hours)', prod: 'rate(1 hour)' };
const name = env => `3fc-${env}-${service}`;
const roleArn = (env, account) => `arn:aws:iam::${account}:role/${name(env)}`;
const functionArn = intent => `arn:aws:lambda:${intent.region}:${intent.accountId}:function:${name(intent.env)}`;
const ruleArn = intent => `arn:aws:events:${intent.region}:${intent.accountId}:rule/${name(intent.env)}`;
const tableArn = intent => `arn:aws:dynamodb:${intent.region}:${intent.accountId}:table/${intent.tableName}`;

function verifyIntent(intent, env, head) {
  assert(['qa', 'prod'].includes(env) && intent.env === env && intent.service === service);
  assert(/^[a-f0-9]{40}$/.test(head) && intent.gitCommit === head, 'Missing reviewed cleanup commit');
  assert(/^\d{12}$/.test(intent.accountId) && /^[a-z]{2}(?:-[a-z]+)+-\d$/.test(intent.region));
  assert.equal(intent.tableName, `3fc-${env}-app`);
  assert.equal(intent.role, roleArn(env, intent.accountId));
  assert(['true', 'false'].includes(intent.enabled), 'Invalid cleanup switch');
  if (intent.controlRetirementMode !== undefined)
    assert(['off', 'metadata', 'all'].includes(intent.controlRetirementMode), 'Invalid control retirement mode');
  assert(/^[A-Za-z0-9+/]{43}=$/.test(intent.codeSha256), 'Missing cleanup package fingerprint');
}

export function verifyCleanupSnapshot(intent, snapshot, env = intent.env, head = intent.gitCommit) {
  verifyIntent(intent, env, head);
  assert.equal(snapshot.table.arn, tableArn(intent));
  assert.equal(snapshot.table.status, 'ACTIVE');
  assert(snapshot.table.id, 'Missing cleanup table identity');
  const fn = snapshot.function;
  assert.equal(fn.name, name(env));
  assert.equal(fn.arn, functionArn(intent));
  assert.equal(fn.role, intent.role);
  assert.equal(fn.codeSha256, intent.codeSha256);
  assert(fn.revisionId, 'Missing cleanup function revision');
  assert.equal(fn.lastUpdateStatus, 'Successful');
  assert.equal(fn.state, 'Active');
  assert.equal(fn.handler, 'api/src/lambda-player-history.cleanupHandler');
  assert.equal(fn.runtime, 'nodejs22.x');
  assert.deepEqual(fn.architectures, ['arm64']);
  assert.equal(fn.memorySize, 256);
  assert.equal(fn.timeout, 30);
  assert.equal(fn.enabled, intent.enabled);
  if (intent.controlRetirementMode !== undefined) assert.equal(fn.controlRetirementMode, intent.controlRetirementMode);
  assert.equal(fn.tableName, intent.tableName);
  const rule = snapshot.rule;
  assert.equal(rule.Arn, ruleArn(intent));
  assert.equal(rule.ScheduleExpression, scheduleByEnvironment[env], 'Unexpected cleanup schedule for the environment');
  assert.equal(rule.State, intent.enabled === 'true' ? 'ENABLED' : 'DISABLED');
  assert.deepEqual(snapshot.targets, [{
    Id: 'PlayerHistoryCleanup', Arn: fn.arn, RetryPolicy: { MaximumEventAgeInSeconds: 300, MaximumRetryAttempts: 0 },
  }]);
  const statements = snapshot.invokePolicy;
  assert.equal(statements.length, 1, 'Expected one scoped cleanup invoke permission');
  const [permission] = statements;
  assert.equal(permission.Effect, 'Allow');
  assert.deepEqual(permission.Principal, { Service: 'events.amazonaws.com' });
  assert.equal(permission.Action, 'lambda:InvokeFunction');
  assert.equal(permission.Resource, fn.arn);
  assert.deepEqual(permission.Condition, { ArnLike: { 'AWS:SourceArn': rule.Arn } });
}

export function readCleanupSnapshot(intent) {
  const read = (...args) => {
    const profile = process.env.AWS_PROFILE;
    return JSON.parse(execFileSync('aws', [...args, ...(profile ? ['--profile', profile] : []),
      '--region', intent.region, '--no-cli-pager', '--output', 'json'], { encoding: 'utf8', timeout: 30000 }));
  };
  assert.equal(read('sts', 'get-caller-identity', '--query', 'Account'), intent.accountId, 'Unexpected cleanup account');
  const functionName = name(intent.env);
  const control = intent.controlRetirementMode === undefined ? '' :
    ',controlRetirementMode:Environment.Variables.HISTORY_CONTROL_RETIREMENT_MODE';
  const scope = '{name:FunctionName,arn:FunctionArn,role:Role,codeSha256:CodeSha256,revisionId:RevisionId,' +
    'lastUpdateStatus:LastUpdateStatus,state:State,handler:Handler,runtime:Runtime,architectures:Architectures,' +
    'memorySize:MemorySize,timeout:Timeout,enabled:Environment.Variables.HISTORY_CLEANUP_ENABLED,' +
    `tableName:Environment.Variables.DYNAMODB_TABLE${control}}`;
  return {
    table: read('dynamodb', 'describe-table', '--table-name', intent.tableName,
      '--query', 'Table.{arn:TableArn,id:TableId,status:TableStatus}'),
    function: read('lambda', 'get-function-configuration', '--function-name', functionName, '--query', scope),
    rule: read('events', 'describe-rule', '--name', functionName, '--query', '{Arn:Arn,State:State,ScheduleExpression:ScheduleExpression}'),
    targets: read('events', 'list-targets-by-rule', '--rule', functionName, '--query', 'Targets'),
    invokePolicy: JSON.parse(read('lambda', 'get-policy', '--function-name', functionName).Policy).Statement,
  };
}

function main([env, head, mode, ...extra]) {
  assert(!extra.length && ['qa', 'prod'].includes(env) && /^[a-f0-9]{40}$/.test(head ?? '') &&
    (mode === undefined || mode === '--capture'), 'Usage: verify-player-history-cleanup.mjs <qa|prod> <head> [--capture]');
  const directory = `out/deploy/${env}`;
  const file = `${directory}/${service}-deploy-manifest.json`;
  const intent = mode === '--capture' ? {
    env, service, gitCommit: head, deployedAtUtc: new Date().toISOString(), region: process.env.AWS_REGION,
    accountId: process.env.HISTORY_ACCOUNT_ID, tableName: process.env.DYNAMODB_TABLE,
    enabled: process.env.HISTORY_CLEANUP_ENABLED, role: process.env.HISTORY_CLEANUP_ROLE_ARN,
    controlRetirementMode: process.env.HISTORY_CONTROL_RETIREMENT_MODE ?? 'off',
    codeSha256: createHash('sha256').update(readFileSync('.serverless/cleanup.zip')).digest('base64'),
  } : JSON.parse(readFileSync(file, 'utf8'));
  verifyIntent(intent, env, head);
  if (mode !== '--capture') verifyCleanupSnapshot(intent, intent.snapshot, env, head);
  const snapshot = readCleanupSnapshot(intent);
  verifyCleanupSnapshot(intent, snapshot, env, head);
  if (mode === '--capture') {
    mkdirSync(directory, { recursive: true });
    writeFileSync(file, `${JSON.stringify({ ...intent, snapshot }, null, 2)}\n`);
  } else {
    assert.deepEqual(snapshot, intent.snapshot, 'Cleanup deployment changed after acceptance');
  }
  process.stdout.write('[deploy] History cleanup function, table and schedule match the accepted deployment.\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`History cleanup deployment verification failed: ${error.message}`);
    process.exitCode = 1;
  }
}
