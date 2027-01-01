#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DescribeTableCommand, DynamoDBClient, GetItemCommand, QueryCommand, ScanCommand, TransactWriteItemsCommand,
} from '@aws-sdk/client-dynamodb';

const accountId = '301691475109';
const region = 'ap-southeast-2';
const manifestFields = ['stage', 'profile', 'tableId', 'leagueId', 'seasonId', 'gameId', 'gameStartTs', 'playerIds'];
const fingerprintPattern = /^[a-f0-9]{64}$/;
const tableIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

class OperatorError extends Error {}

function fail(message) {
  throw new OperatorError(message);
}

async function readManifest(path) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    fail('The manifest must be a readable JSON file.');
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
      Object.keys(manifest).length !== manifestFields.length || !manifestFields.every(field => Object.hasOwn(manifest, field)) ||
      !['qa', 'prod'].includes(manifest.stage) || typeof manifest.profile !== 'string' || !/^[\w.-]{1,128}$/.test(manifest.profile) ||
      typeof manifest.tableId !== 'string' || !tableIdPattern.test(manifest.tableId)) {
    fail('The manifest must specify a QA or production scope, an explicit AWS profile and the exact DynamoDB table ID.');
  }
  return manifest;
}

export function awsEnvironment() {
  if (Object.entries(process.env).some(([name, value]) => name.startsWith('AWS_ENDPOINT_URL') && value)) {
    fail('Remove custom AWS endpoint settings before running the correction.');
  }
  const env = {
    ...process.env,
    AWS_CLI_AUTO_PROMPT: 'off',
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true',
    AWS_MAX_ATTEMPTS: '2',
    AWS_PAGER: '',
  };
  for (const name of [
    'AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN',
    'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI',
    'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
  ]) delete env[name];
  return env;
}

export function awsJson(args, env, failureMessage) {
  try {
    return JSON.parse(execFileSync('aws', [...args, '--region', region, '--output', 'json'], {
      env, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'],
    }));
  } catch {
    fail(failureMessage);
  }
}

export function authenticate(profile) {
  const env = awsEnvironment();
  const exported = awsJson(['configure', 'export-credentials', `--profile=${profile}`, '--format', 'process'], env,
    'Could not load AWS credentials for the selected profile. Check that its SSO session is active.');
  const { Version, AccessKeyId, SecretAccessKey, SessionToken, Expiration } = exported ?? {};
  const expiration = new Date(Expiration);
  if (Version !== 1 || ![AccessKeyId, SecretAccessKey, SessionToken].every(value => typeof value === 'string' && value.trim()) ||
      !(expiration.getTime() > Date.now())) {
    fail('The selected profile must supply valid temporary AWS credentials.');
  }
  // Verify the same credentials that will sign every DynamoDB request.
  const caller = awsJson(['sts', 'get-caller-identity', '--endpoint-url', `https://sts.${region}.amazonaws.com`], {
    ...env, AWS_ACCESS_KEY_ID: AccessKeyId, AWS_SECRET_ACCESS_KEY: SecretAccessKey, AWS_SESSION_TOKEN: SessionToken,
  }, 'Could not verify the AWS caller.');
  if (caller?.Account !== accountId || typeof caller.Arn !== 'string' ||
      !new RegExp(`^arn:aws:(sts|iam)::${accountId}:[^\\s]+$`).test(caller.Arn)) {
    fail('The AWS caller is outside the 3FC account.');
  }
  return {
    credentials: { accessKeyId: AccessKeyId, secretAccessKey: SecretAccessKey, sessionToken: SessionToken, expiration },
    actorRef: createHash('sha256').update(JSON.stringify(['finished-registration-correction', caller.Arn])).digest('hex'),
  };
}

export async function verifyTable(client, stage, tableId) {
  const tableName = `3fc-${stage}-app`;
  const tableArn = `arn:aws:dynamodb:${region}:${accountId}:table/${tableName}`;
  let table;
  try {
    ({ Table: table } = await client.send(new DescribeTableCommand({ TableName: tableName }), {
      abortSignal: AbortSignal.timeout(15_000),
    }));
  } catch {
    fail('Could not verify the DynamoDB table for the selected stage.');
  }
  if (table?.TableStatus !== 'ACTIVE' || table.TableName !== tableName || table.TableArn !== tableArn || table.TableId !== tableId) {
    fail('The active DynamoDB table does not match the manifest.');
  }
  return tableArn;
}

export function scopedClient(client, tableArn, operation, allowScan = false) {
  return {
    send(command) {
      const read = (command instanceof GetItemCommand || command instanceof QueryCommand ||
        (allowScan && command instanceof ScanCommand)) && command.input.TableName === tableArn;
      const write = operation === 'apply' && command instanceof TransactWriteItemsCommand && command.input.TransactItems?.length &&
        command.input.TransactItems.every(item => (item.ConditionCheck ?? item.Delete ?? item.Put ?? item.Update)?.TableName === tableArn);
      if (!read && !write) fail('The command exceeded the reviewed DynamoDB scope.');
      return client.send(command, { abortSignal: AbortSignal.timeout(15_000) });
    },
  };
}

async function main(args) {
  const [operation, manifestPath, approvedFingerprint] = args;
  if (!manifestPath || !(operation === 'preview' && args.length === 2 ||
      operation === 'apply' && args.length === 3 && fingerprintPattern.test(approvedFingerprint))) {
    fail('Usage: node scripts/finished-registration-correction.mjs preview|apply <manifest-file> [<approved-fingerprint>]');
  }
  const { stage, profile, tableId, ...scope } = await readManifest(manifestPath);
  let correctionModule;
  try {
    correctionModule = await import('../api/dist/data/finished-registration-correction.js');
  } catch {
    fail('Build the contracts and API workspaces before running the correction.');
  }
  const { FinishedRegistrationCorrection, FinishedRegistrationCorrectionError, validateFinishedCorrectionScope } = correctionModule;
  try {
    const validatedScope = validateFinishedCorrectionScope(stage, scope);
    const { credentials, actorRef } = authenticate(profile);
    const client = new DynamoDBClient({ region, credentials, maxAttempts: 2, endpoint: `https://dynamodb.${region}.amazonaws.com` });
    try {
      const tableArn = await verifyTable(client, stage, tableId);
      const correction = new FinishedRegistrationCorrection(scopedClient(client, tableArn, operation), tableArn);
      const result = operation === 'preview' ? await correction.preview(validatedScope) : await correction.apply(validatedScope, approvedFingerprint, actorRef);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } finally {
      client.destroy();
    }
  } catch (error) {
    if (error instanceof FinishedRegistrationCorrectionError) fail(`Finished registration correction blocked (${error.code}).`);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`${error instanceof OperatorError ? error.message : 'The correction command could not finish.'}\n`);
    process.exitCode = 1;
  });
}
