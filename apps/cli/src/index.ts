#!/usr/bin/env bun
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import {
	assertBrowserSessionBundle,
	isBrowserSessionResult,
	readLengthPrefixedJson,
	writeLengthPrefixedJson,
	type BrowserSessionAccess,
	type BrowserSessionBundle,
	type BrowserSessionInput,
} from "@sickrat/browser-session";
import { passwordMeetsConstraints, canonicalApprovalPayload, isOAuthReferenceSegment, type ApprovalRequestCreate, type BrowserSessionGrant, type EncryptedGrant, type GrantPayload, type OAuthProvider, type PairingCodeResponse, type PairingCodeStatusResponse } from "@sickrat/protocol";
import { parseBrowserSessionReference, parseSickratUri, resourceRequestForEnv, type ParsedEnvResource } from "./resource-requests.js";
import QRCode from "qrcode";
import { generationPolicies } from "./password-requests.js";
import { startMcp } from "./mcp.js";
import { cloudflareProvisioningScopes } from "./cloudflare-scopes.js";
import { isCloudflareAuthenticationError, refreshCloudflareOAuth, retryCloudflareAuthentication, shouldRefreshCloudflareOAuth, type CloudflareOAuthState } from "./cloudflare-auth.js";
import { formatOAuthProvider, parseConnectionReference, parseProviderCommand, providerListLine, providerSetupUrl } from "./oauth-management.js";

type Config = {
	workerUrl?: string;
	deviceId?: string;
	label?: string;
	signingPrivateKey?: JsonWebKey;
	signingPublicKey?: JsonWebKey;
	pairedAt?: string;
	cloudflare?: CloudflareOAuthState;
	vaults?: Array<{
		name: string;
		slug: string;
		accountId: string;
		accountName: string;
		scriptName: string;
		d1Name: string;
		d1Id: string;
		r2Name?: string;
		workerUrl: string;
		createdAt: string;
		vapidPublicKey?: string;
		vapidPrivateKey?: string;
	}>;
};

type GrantCache = {
	version: 2;
	entries: GrantCacheEntry[];
};

type GrantCacheEntry = {
	workerUrl: string;
	deviceId: string;
	resourceKeys: string[];
	grantCiphertext: string;
	grantIv: string;
	approvedAt: string;
	expiresAt: string;
	command: string;
	message?: string;
};

type CloudflareAccount = {
	id: string;
	name: string;
};

type CloudflareD1Database = {
	uuid: string;
	name: string;
	created_at?: string;
};

type CloudflareR2Bucket = {
	name: string;
	creation_date?: string;
};

type CloudflareWorkersSubdomain = {
	subdomain?: string;
	enabled?: boolean;
	previews_enabled?: boolean;
};

type CloudflareWorkerScriptSummary = {
	id: string;
	migration_tag?: string;
	created_on?: string;
	modified_on?: string;
};

type AssetManifest = Record<string, { hash: string; size: number }>;

type AssetFile = {
	manifestPath: string;
	filePath: string;
	hash: string;
	contentType: string;
};

type AssetUploadSession = {
	jwt: string;
	buckets: string[][];
};

type ConfiguredVault = NonNullable<Config["vaults"]>[number];

type VaultManifest = {
	manifestVersion: 1;
	vaultName: string;
	slug: string;
	sickratVersion: string;
	artifactVersion: string;
	schemaVersion: number;
	workerScriptName: string;
	workerUrl: string;
	resources: {
		d1: {
			databaseName: string;
			databaseId: string;
		};
		r2: {
			bucketName: string;
			binding: "BROWSER_SESSION_ARTIFACTS";
		};
		worker: {
			scriptName: string;
			workersDevUrl: string;
		};
		durableObjects: Array<{
			binding: string;
			className: string;
		}>;
		vars: string[];
		secrets: string[];
	};
	migrationsApplied: string[];
	lastUpdate: {
		startedAt: string;
		finishedAt: string;
		fromVersion: string;
		toVersion: string;
	} | null;
};

type GitHubRelease = {
	tag_name: string;
	html_url: string;
	assets: Array<{
		name: string;
		browser_download_url: string;
	}>;
};

type D1QueryResult<T> = {
	results?: T[];
	success?: boolean;
	meta?: unknown;
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const configPath = join(homedir(), ".sickrat", "config.json");
const grantCachePath = join(homedir(), ".sickrat", "grant-cache.json");
const sourcePath = fileURLToPath(import.meta.url);
const grantWrapInfo = textEncoder.encode("sickrat:cli-grant:v1");
const grantWrapSalt = textEncoder.encode("sickrat:grant-ecdh:v1");
const defaultCloudflareClientId = "768469d277d474beaedd85115b63a81d";
const cliVersion = "0.1.55";
const releaseBaseUrl = "https://github.com/netanelgilad/sickrat/releases/download";
let cloudflareRefreshPromise: Promise<string> | null = null;

type OAuthConnection = {
	id: string;
	providerId: string;
	connectionName: string;
	accountLabel: string;
	accountSubject: string;
	grantedScopes: string[];
	tokenType: string;
	accessTokenExpiresAt: string | null;
	providerMetadata: Record<string, unknown> | null;
	createdAt: string;
	updatedAt: string;
	lastUsedAt: string | null;
	revokedAt: string | null;
};

type WebArtifact = {
	workerDir: string;
	clientDir: string;
	build?: () => Promise<void>;
};

function resolveRepoRoot() {
	const starts = [
		process.env.SICKRAT_REPO_ROOT ? resolve(process.env.SICKRAT_REPO_ROOT) : null,
		resolve(dirname(sourcePath), "../../.."),
		resolve(dirname(process.execPath), "../../.."),
		process.cwd(),
	].filter((value): value is string => Boolean(value));

	for (const start of starts) {
		const found = findRepoRoot(start);
		if (found) return found;
	}

	return null;
}

function findRepoRoot(start: string) {
	let current = resolve(start);
	while (true) {
		const packageJsonPath = join(current, "package.json");
		if (existsSync(packageJsonPath) && existsSync(join(current, "apps/web"))) {
			try {
				const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));
				if (packageJson.name === "sickrat") return current;
			} catch {
				// Keep walking upward.
			}
		}

		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

async function resolveWebArtifact(): Promise<WebArtifact> {
	const explicitDist = process.env.SICKRAT_WEB_DIST ? resolve(process.env.SICKRAT_WEB_DIST) : null;
	if (explicitDist) {
		const workerDir = join(explicitDist, "sickrat");
		const clientDir = join(explicitDist, "client");
		if (existsSync(join(workerDir, "index.js")) && existsSync(join(clientDir, "index.html"))) {
			return { workerDir, clientDir };
		}
		throw new Error(`SICKRAT_WEB_DIST does not look like a Sickrat web artifact: ${explicitDist}`);
	}

	const repoRoot = resolveRepoRoot();
	if (repoRoot) {
		const webWorkspace = join(repoRoot, "apps/web");
		const workerDir = join(webWorkspace, "dist/sickrat");
		const clientDir = join(webWorkspace, "dist/client");
		return {
			workerDir,
			clientDir,
			build: () => runCommand("npm", ["--workspace", "apps/web", "run", "build"], { cwd: repoRoot }),
		};
	}

	return await downloadReleaseWebArtifact(cliVersion);
}

async function downloadReleaseWebArtifact(version: string, force = false): Promise<WebArtifact> {
	const normalizedVersion = version.startsWith("v") ? version.slice(1) : version;
	const cacheRoot = join(homedir(), ".sickrat", "artifacts", `web-v${normalizedVersion}`);
	const workerDir = join(cacheRoot, "sickrat");
	const clientDir = join(cacheRoot, "client");
	if (!force && existsSync(join(workerDir, "index.js")) && existsSync(join(clientDir, "index.html"))) {
		return { workerDir, clientDir };
	}

	await rm(cacheRoot, { recursive: true, force: true });
	await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
	const tempDir = await mkdtemp(join(tmpdir(), "sickrat-web-"));
	const archivePath = join(tempDir, "sickrat-web-dist.tar.gz");
	const tag = version.startsWith("v") ? version : `v${version}`;
	const url = `${releaseBaseUrl}/${tag}/sickrat-web-dist.tar.gz`;

	try {
		console.error(`Downloading Sickrat web artifact ${tag}...`);
		await downloadVerifiedReleaseAsset(tag, "sickrat-web-dist.tar.gz", archivePath);
		await runCommand("tar", ["-xzf", archivePath, "-C", cacheRoot]);
		if (!existsSync(join(workerDir, "index.js")) || !existsSync(join(clientDir, "index.html"))) {
			throw new Error("Downloaded web artifact is missing expected client/ or sickrat/ output.");
		}
		return { workerDir, clientDir };
	} catch (error) {
		await rm(cacheRoot, { recursive: true, force: true });
		throw new Error(
			`${error instanceof Error ? error.message : String(error)} Set SICKRAT_WEB_DIST to a local web artifact directory if you are using an unreleased CLI build.`,
		);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

async function fetchLatestRelease() {
	const response = await fetch("https://api.github.com/repos/netanelgilad/sickrat/releases/latest", {
		headers: {
			accept: "application/vnd.github+json",
			"user-agent": `sickrat-cli/${cliVersion}`,
		},
	});
	if (!response.ok) throw new Error(`GitHub latest release lookup failed with HTTP ${response.status}.`);
	return (await response.json()) as GitHubRelease;
}

async function downloadUrlToFile(url: string, destination: string) {
	const response = await fetch(url, {
		headers: { "user-agent": `sickrat-cli/${cliVersion}` },
	});
	if (!response.ok) throw new Error(`Download failed with HTTP ${response.status}: ${url}`);
	await writeFile(destination, new Uint8Array(await response.arrayBuffer()), { mode: 0o600 });
}

async function sha256HexFile(path: string) {
	const bytes = await readFile(path);
	return createHash("sha256").update(bytes).digest("hex");
}

async function downloadVerifiedReleaseAsset(tag: string, assetName: string, destination: string) {
	const base = `${releaseBaseUrl}/${tag}`;
	const tempDir = await mkdtemp(join(tmpdir(), "sickrat-download-"));
	const sumsPath = join(tempDir, "SHA256SUMS");
	try {
		await downloadUrlToFile(`${base}/SHA256SUMS`, sumsPath);
		const sums = await readFile(sumsPath, "utf8");
		const expected = sums
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean)
			.map((line) => line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/))
			.find((match) => match?.[2] === assetName)?.[1]
			?.toLowerCase();
		if (!expected) throw new Error(`SHA256SUMS does not contain ${assetName}.`);
		await downloadUrlToFile(`${base}/${assetName}`, destination);
		const actual = await sha256HexFile(destination);
		if (actual !== expected) {
			await rm(destination, { force: true });
			throw new Error(`Checksum mismatch for ${assetName}. Expected ${expected}, got ${actual}.`);
		}
		return { expected, actual };
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

async function writeVaultUrlQrCode(workerUrl: string, slug: string) {
	const tempDir = await mkdtemp(join(tmpdir(), `sickrat-vault-${slug}-`));
	const qrPath = join(tempDir, "vault-url.png");
	await QRCode.toFile(qrPath, workerUrl, {
		type: "png",
		errorCorrectionLevel: "M",
		margin: 2,
		width: 1024,
	});
	return qrPath;
}

function printAndExit(output: string, exitCode = 0): never {
	(exitCode === 0 ? console.log : console.error)(output);
	process.exit(exitCode);
}

function usage(exitCode = 0): never {
	const output = `sickrat
Version: ${cliVersion}

Usage:
  sickrat login [--client-id <id>] [--port <port>]
  sickrat vault create [name] [--account-id <id>]
  sickrat vault status [name]
  sickrat vault update [name] [--dry-run] [--yes] [--force-unlock]
  sickrat self update [--yes]
  sickrat update [--yes]
  sickrat mcp [--transport stdio|http] [--port 8789] [--token-file <path>] [--public-url https://host/mcp]
  sickrat pair <worker-url> [--label <name>]
  sickrat provider list [--json]
  sickrat provider show <provider> [--json]
  sickrat provider configure <provider> --client-id <id> [--json]
  sickrat connection list [--all] [--json]
  sickrat connection show <provider>/<name> [--json]
  sickrat connection connect <provider>/<name>
  sickrat connection rename <provider>/<name> <new-name>
  sickrat connection disconnect <provider>/<name> [--yes]
  sickrat connection reauthorize <provider>/<name>
  sickrat notifications list --setup-file <path> [--json]
  sickrat notifications remove <id> --setup-file <path> --yes
  sickrat run [--generate-env KEY=new/ref] [--password-constraints KEY={JSON}] [--env KEY=ref] [--env-file <path>] [--message <why>] [--access-for <duration>] [--approval-timeout <duration>] -- <command...>
  sickrat browser-session create <ref> [--message <why>] [--approval-timeout <duration>] [--transaction-timeout <duration>] -- <producer...>
  sickrat browser-session run <ref> [--read-only] [--message <why>] [--approval-timeout <duration>] [--transaction-timeout <duration>] -- <consumer...>
  sickrat browser-session replace <ref> [--message <why>] [--approval-timeout <duration>] [--transaction-timeout <duration>] -- <producer...>
  sickrat reveal <ref> [--message <why>] [--approval-timeout <duration>]

Examples:
  sickrat login
  sickrat vault create personal
  sickrat vault status personal
  sickrat vault update personal --dry-run
  sickrat pair https://sickrat-personal.<your-subdomain>.workers.dev
  sickrat provider show x
  sickrat provider configure x --client-id <public-client-id>
  sickrat connection connect x/personal
  sickrat connection list
  sickrat connection disconnect cloudflare/default --yes
  sickrat run --env SERVICE_TOKEN=service/api-token -- npm test
  sickrat run --env SERVICE_TOKEN=service/api-token --access-for 30m -- npm test
  sickrat run --env SERVICE_TOKEN=service/api-token --approval-timeout 15m -- npm test
  sickrat browser-session create chatgpt/primary -- node capture-session.mjs
  sickrat browser-session run chatgpt/primary -- node use-session.mjs
  sickrat reveal service/api-token --message "Manual debug reveal"
`;
	printAndExit(output, exitCode);
}

function commandHelp(command: string): never {
	if (command === "mcp") printAndExit(`Usage: sickrat mcp [--transport stdio|http] [--port 8789] [--token-file <path>] [--public-url https://host/mcp]

Uses the currently paired device. Default: stdio. HTTP binds only to 127.0.0.1;
use a TLS reverse proxy for remote Executor access. HTTP requires a token file
containing at least 32 random bytes encoded as base64url. Never put it in chat.
Access requests require phone approval; collect_access returns plaintext once.
See docs/mcp.md for setup, lifecycle, and security boundaries.
`);
	const help: Record<string, string> = {
		login: `sickrat login

Usage:
  sickrat login [--client-id <id>] [--port <port>]

Starts Cloudflare OAuth login and stores local control-plane state.
`,
		"vault create": `sickrat vault create

Usage:
  sickrat vault create [name] [--account-id <id>]

Creates or updates a user-owned Sickrat vault in the selected Cloudflare account.
`,
		"vault status": `sickrat vault status

Usage:
  sickrat vault status [name]

Shows the local and remote deployment status for a user-owned Sickrat vault.
`,
		"vault update": `sickrat vault update

Usage:
  sickrat vault update [name] [--dry-run] [--yes] [--force-unlock]

Updates a user-owned Sickrat vault Worker API and deployment manifest using verified release artifacts.
`,
		"self update": `sickrat self update

Usage:
  sickrat self update [--yes]

Downloads, verifies, and atomically replaces the local Sickrat CLI binary when a newer release exists.
`,
		update: `sickrat update

Usage:
  sickrat update [--yes]

Updates the local CLI if needed, then updates the selected/default user-owned vault.
`,
		pair: `sickrat pair

Usage:
  sickrat pair <worker-url> [--label <name>]

Pairs this machine with an existing Sickrat vault after phone approval.
`,
		provider: `sickrat provider

Usage:
  sickrat provider list [--json]
  sickrat provider show <provider> [--json]
  sickrat provider configure <provider> --client-id <id> [--json]

Lists the OAuth provider catalog and displays the same setup metadata as the iOS app,
including callback URL, public client ID, PKCE/persistent-access support, and scope
risk classifications. Configure saves or replaces a public OAuth client ID; Sickrat's
current providers are public PKCE clients and do not use client secrets.
`,
		connection: `sickrat connection

Usage:
  sickrat connection list [--all] [--json]
  sickrat connection show <provider>/<name> [--json]
  sickrat connection connect <provider>/<name>
  sickrat connection rename <provider>/<name> <new-name>
  sickrat connection disconnect <provider>/<name> [--yes]
  sickrat connection reauthorize <provider>/<name>

Lists and manages the OAuth connections in the paired vault. Connection details include
the provider, account identity, granted scopes, timestamps, and last-used time.
Connect and reauthorize open the corresponding native iOS flow because OAuth consent and
the refresh token stay protected by the device-authenticated vault key and are never available
to the CLI.
`,
		run: `sickrat run

Generated passwords: --generate-env KEY=new/ref; --password-constraints 'KEY={"length":18,"symbols":false}'.
Rules: exact length 8–128; uppercase/lowercase/numbers/symbols booleans require or forbid each class;
ambiguous=false excludes Il1O0; symbolCharacters and excludeCharacters are printable ASCII lists.
The owner creates the password in iOS. Generation requires a new ref and a compatible updated vault.

Usage:
  sickrat run [--env KEY=ref] [--env-file <path>] [--message <why>] [--access-for <duration>] [--approval-timeout <duration>] -- <command...>

Requests phone approval for referenced secrets, injects approved values into the child process environment, and never prints secret values.
Use --access-for, for example 15m or 1h, to ask the user for a timed local grant that can be reused by later sickrat run calls until it expires.
Use --approval-timeout, for example 10m or 1h, when the CLI should wait longer for you to approve the current request.

Examples:
  sickrat run --generate-env NEW_PASSWORD=service/password/next --password-constraints 'NEW_PASSWORD={"length":18,"symbols":false}' -- <command>
  sickrat run --env SERVICE_USERNAME=service/username --env SERVICE_PASSWORD=service/password -- npm run sync:service
  sickrat run --env SERVICE_TOKEN=service/api-token --access-for 30m -- npm run sync:service
  sickrat run --env SERVICE_TOKEN=service/api-token --approval-timeout 15m -- npm run sync:service
  sickrat run --env-file .env.sickrat -- npm run sync:service
`,
		"browser-session": `sickrat browser-session

Usage:
  sickrat browser-session create <ref> [--message <why>] [--approval-timeout <duration>] [--transaction-timeout <duration>] -- <producer...>
  sickrat browser-session run <ref> [--read-only] [--message <why>] [--approval-timeout <duration>] [--transaction-timeout <duration>] -- <consumer...>
  sickrat browser-session replace <ref> [--message <why>] [--approval-timeout <duration>] [--transaction-timeout <duration>] -- <producer...>

The approved bundle and any updated bundle travel only through inherited file descriptors 3 and 4.
Install the helper SDK from the latest release asset:
  npm install https://github.com/netanelgilad/sickrat/releases/latest/download/sickrat-browser-session-sdk.tgz

The child reads one four-byte big-endian length-prefixed JSON request from the descriptor named by
SICKRAT_BROWSER_SESSION_INPUT_FD and writes one framed commit or abort result to the descriptor named
by SICKRAT_BROWSER_SESSION_OUTPUT_FD. Descriptor numbers are non-secret; bundle contents are secret.
Use @sickrat/browser-session unless the child intentionally implements the bounded framing, validation,
deadline, and one-shot transaction rules itself. Browser and HTTP behavior remains userland-owned.
`,
		reveal: `sickrat reveal

Usage:
  sickrat reveal <ref> [--message <why>] [--approval-timeout <duration>]

Requests a secret from a paired Sickrat vault and prints it to stdout. This is explicit manual/debug reveal mode.
`,
	};
	printAndExit(help[command] ?? "", help[command] ? 0 : 1);
}

function hasHelpFlag(args: string[]) {
	return args.includes("--help") || args.includes("-h");
}

function unknownCommand(command: string): never {
	printAndExit(`Unknown command: ${command}\nRun sickrat --help for usage.`, 1);
}

function formatConnectionTime(value: string | null) {
	return value ?? "never";
}

function connectionReference(connection: OAuthConnection) {
	return `${connection.providerId}/${connection.connectionName}`;
}

async function listOAuthProviders() {
	const config = await readConfig();
	if (!config.workerUrl) throw new Error("No paired Sickrat vault is configured. Run sickrat pair <worker-url> first.");
	return (await api<{ providers: OAuthProvider[] }>(config.workerUrl, "/api/oauth/providers")).providers;
}

async function findOAuthProvider(providerId: string) {
	const provider = (await listOAuthProviders()).find((item) => item.id === providerId);
	if (!provider) throw new Error(`OAuth provider ${providerId} is not supported by this vault.`);
	return provider;
}

async function providerCommand(args: string[]) {
	if (!args[1]) commandHelp("provider");
	const command = parseProviderCommand(args.slice(1));
	if (command.action === "list") {
		const providers = await listOAuthProviders();
		if (command.json) console.log(JSON.stringify(providers, null, 2));
		else for (const provider of providers) console.log(providerListLine(provider));
		return;
	}
	if (command.action === "show") {
		const provider = await findOAuthProvider(command.providerId);
		if (command.json) console.log(JSON.stringify(provider, null, 2));
		else console.log(formatOAuthProvider(provider));
		return;
	}
	const config = await readConfig();
	if (!config.workerUrl) throw new Error("No paired Sickrat vault is configured. Run sickrat pair <worker-url> first.");
	const result = await api<{ provider: OAuthProvider }>(config.workerUrl, `/api/oauth/providers/${encodeURIComponent(command.providerId)}/config`, {
		method: "PUT",
		body: JSON.stringify({ clientId: command.clientId }),
	});
	if (command.json) console.log(JSON.stringify(result.provider, null, 2));
	else console.log(`${result.provider.name} OAuth client configured. Callback URL: ${result.provider.redirectUri}`);
}

async function listOAuthConnections(includeRevoked: boolean) {
	const config = await readConfig();
	if (!config.workerUrl) throw new Error("No paired Sickrat vault is configured. Run sickrat pair <worker-url> first.");
	const result = await api<{ connections: OAuthConnection[] }>(config.workerUrl, "/api/oauth/connections");
	return result.connections.filter((connection) => includeRevoked || !connection.revokedAt);
}

async function findOAuthConnection(reference: string, includeRevoked = false) {
	const target = parseConnectionReference(reference);
	const connection = (await listOAuthConnections(includeRevoked)).find((item) => item.providerId === target.providerId && item.connectionName === target.connectionName);
	if (!connection) throw new Error(`OAuth connection ${reference} was not found.`);
	return connection;
}

function printOAuthConnection(connection: OAuthConnection) {
	console.log(`Reference: ${connectionReference(connection)}`);
	console.log(`ID: ${connection.id}`);
	console.log(`Provider: ${connection.providerId}`);
	console.log(`Name: ${connection.connectionName}`);
	console.log(`Account: ${connection.accountLabel}`);
	console.log(`Account subject: ${connection.accountSubject}`);
	console.log(`Scopes: ${connection.grantedScopes.join(", ")}`);
	console.log(`Token type: ${connection.tokenType}`);
	console.log(`Access token expires: ${formatConnectionTime(connection.accessTokenExpiresAt)}`);
	console.log(`Created: ${connection.createdAt}`);
	console.log(`Updated: ${connection.updatedAt}`);
	console.log(`Last used: ${formatConnectionTime(connection.lastUsedAt)}`);
	console.log(`Status: ${connection.revokedAt ? `disconnected (${connection.revokedAt})` : "connected"}`);
}

async function connectionCommand(args: string[]) {
	const subcommand = args[1];
	if (!subcommand || hasHelpFlag(args)) commandHelp("connection");
	if (subcommand === "list") {
		const unsupported = args.slice(2).filter((arg) => arg !== "--all" && arg !== "--json");
		if (unsupported.length) throw new Error(`Unknown sickrat connection list option: ${unsupported[0]}`);
		const connections = await listOAuthConnections(args.includes("--all"));
		if (args.includes("--json")) return void console.log(JSON.stringify(connections, null, 2));
		if (!connections.length) return void console.log("No OAuth connections.");
		for (const connection of connections) console.log(`${connectionReference(connection)}\t${connection.accountLabel}\tlast used: ${formatConnectionTime(connection.lastUsedAt)}\t${connection.revokedAt ? "disconnected" : "connected"}`);
		return;
	}
	if (subcommand === "show") {
		const reference = args[2];
		if (!reference || args.slice(3).some((arg) => arg !== "--json")) commandHelp("connection");
		const connection = await findOAuthConnection(reference);
		if (args.includes("--json")) console.log(JSON.stringify(connection, null, 2)); else printOAuthConnection(connection);
		return;
	}
	if (subcommand === "connect") {
		if (!args[2] || args.length !== 3) commandHelp("connection");
		const target = parseConnectionReference(args[2]);
		await findOAuthProvider(target.providerId);
		const config = await readConfig();
		if (!config.workerUrl) throw new Error("No paired Sickrat vault is configured. Run sickrat pair <worker-url> first.");
		console.log(`Opening the secure connection flow for ${args[2]}.`);
		openBrowser(providerSetupUrl(config.workerUrl, target.providerId, target.connectionName));
		return;
	}
	if (subcommand === "rename") {
		const [reference, newName] = [args[2], args[3]];
		if (!reference || !newName || args.length !== 4) commandHelp("connection");
		if (!isOAuthReferenceSegment(newName)) throw new Error("Connection names must use lowercase letters, numbers, and hyphens.");
		const connection = await findOAuthConnection(reference);
		const config = await readConfig();
		const result = await api<{ connection: OAuthConnection }>(config.workerUrl!, `/api/oauth/connections/${encodeURIComponent(connection.id)}/name`, { method: "POST", body: JSON.stringify({ connectionName: newName }) });
		console.log(`Renamed ${reference} to ${connectionReference(result.connection)}.`);
		return;
	}
	if (subcommand === "disconnect") {
		const reference = args[2];
		if (!reference || args.slice(3).some((arg) => arg !== "--yes")) commandHelp("connection");
		const connection = await findOAuthConnection(reference);
		if (!args.includes("--yes")) {
			if (!process.stdin.isTTY) throw new Error("Refusing to disconnect without --yes when stdin is not interactive.");
			const readline = createInterface({ input: process.stdin, output: process.stderr });
			try { if (!/^y(es)?$/i.test((await readline.question(`Disconnect ${reference} (${connection.accountLabel})? [y/N] `)).trim())) return void console.log("Cancelled."); } finally { readline.close(); }
		}
		const config = await readConfig();
		await api(config.workerUrl!, `/api/oauth/connections/${encodeURIComponent(connection.id)}/revoke`, { method: "POST" });
		console.log(`Disconnected ${reference}.`);
		return;
	}
	if (subcommand === "reauthorize") {
		if (!args[2] || args.length !== 3) commandHelp("connection");
		const connection = await findOAuthConnection(args[2]);
		const config = await readConfig();
		console.log(`Opening the secure reauthorization flow for ${connectionReference(connection)}.`);
		openBrowser(`${config.workerUrl}/connections/${encodeURIComponent(connection.id)}`);
		return;
	}
	throw new Error(`Unknown sickrat connection command: ${subcommand}`);
}

function bytesToBase64Url(bytes: Uint8Array) {
	return Buffer.from(bytes).toString("base64url");
}

function base64UrlToBytes(value: string) {
	return new Uint8Array(Buffer.from(value, "base64url"));
}

function trimLeadingZeroes(bytes: Uint8Array) {
	let index = 0;
	while (index < bytes.length - 1 && bytes[index] === 0) index += 1;
	return bytes.slice(index);
}

function leftPad(bytes: Uint8Array, length: number) {
	if (bytes.length === length) return bytes;
	if (bytes.length > length) return bytes.slice(bytes.length - length);
	const output = new Uint8Array(length);
	output.set(bytes, length - bytes.length);
	return output;
}

function normalizeEcdsaSignature(signature: ArrayBuffer) {
	const bytes = new Uint8Array(signature);
	if (bytes.length === 64) return bytes;
	if (bytes[0] !== 0x30) throw new Error(`Unexpected ECDSA signature length: ${bytes.length}`);

	let offset = 2;
	if (bytes[1] === 0x81) offset = 3;
	if (bytes[offset] !== 0x02) throw new Error("Invalid DER signature: missing r marker");
	const rLength = bytes[offset + 1];
	const r = bytes.slice(offset + 2, offset + 2 + rLength);
	offset = offset + 2 + rLength;
	if (bytes[offset] !== 0x02) throw new Error("Invalid DER signature: missing s marker");
	const sLength = bytes[offset + 1];
	const s = bytes.slice(offset + 2, offset + 2 + sLength);

	const output = new Uint8Array(64);
	output.set(leftPad(trimLeadingZeroes(r), 32), 0);
	output.set(leftPad(trimLeadingZeroes(s), 32), 32);
	return output;
}

function getArgValue(args: string[], name: string) {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : null;
}

function getAnyArgValue(args: string[], names: string[]) {
	for (const name of names) {
		const value = getArgValue(args, name);
		if (value) return value;
	}
	return null;
}

function getAllArgValues(args: string[], name: string) {
	const values: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		if (args[index] === name && args[index + 1]) values.push(args[index + 1]);
	}
	return values;
}

function randomBase64Url(byteLength: number) {
	const bytes = new Uint8Array(byteLength);
	crypto.getRandomValues(bytes);
	return bytesToBase64Url(bytes);
}

function parseDuration(value: string | undefined, label: string) {
	if (!value) return undefined;
	const match = value.trim().match(/^(\d+)(s|m|h)?$/i);
	if (!match) throw new Error(`${label} must look like 10m, 1h, or 3600s.`);
	const amount = Number.parseInt(match[1], 10);
	const unit = (match[2] ?? "m").toLowerCase();
	const seconds = unit === "h" ? amount * 3600 : unit === "s" ? amount : amount * 60;
	if (!Number.isInteger(seconds) || seconds < 60 || seconds > 8 * 60 * 60) {
		throw new Error(`${label} must be between 1 minute and 8 hours.`);
	}
	return seconds;
}

function parseAccessDuration(value: string | undefined) {
	return parseDuration(value, "Access duration");
}

function parseApprovalTimeout(value: string | undefined) {
	return parseDuration(value, "Approval timeout");
}

function formatDuration(seconds: number) {
	if (seconds % 3600 === 0) return `${seconds / 3600}h`;
	if (seconds % 60 === 0) return `${seconds / 60}m`;
	return `${seconds}s`;
}

async function sha256Base64Url(value: string) {
	const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(value));
	return bytesToBase64Url(new Uint8Array(digest));
}

function normalizeWorkerUrl(value: string) {
	const url = new URL(value);
	url.pathname = "";
	url.search = "";
	url.hash = "";
	return url.toString().replace(/\/$/, "");
}

async function api<T>(workerUrl: string, path: string, init: RequestInit = {}) {
	const response = await fetch(`${workerUrl}${path}`, {
		...init,
		headers: {
			"content-type": "application/json",
			...(init.headers ?? {}),
		},
	});
	const body = (await response.json().catch(() => null)) as T & { error?: string } | null;
	if (!response.ok) throw new Error(body?.error ?? `Request failed with HTTP ${response.status}`);
	return body as T;
}

async function readConfig() {
	try {
		return JSON.parse(await readFile(configPath, "utf8")) as Config;
	} catch {
		return {} satisfies Config;
	}
}

async function writeConfig(config: Config) {
	await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
	await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

async function readGrantCache() {
	try {
		const cache = JSON.parse(await readFile(grantCachePath, "utf8")) as GrantCache;
		return cache.version === 2 && Array.isArray(cache.entries) ? cache : ({ version: 2, entries: [] } satisfies GrantCache);
	} catch {
		return { version: 2, entries: [] } satisfies GrantCache;
	}
}

async function writeGrantCache(cache: GrantCache) {
	await mkdir(dirname(grantCachePath), { recursive: true, mode: 0o700 });
	await writeFile(grantCachePath, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
}

async function deriveGrantCacheKey(config: Config) {
	const privateKeySeed = config.signingPrivateKey?.d;
	if (!privateKeySeed) throw new Error("No device signing key found. Run sickrat pair <worker-url> first.");
	const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(`sickrat:grant-cache:v1:${privateKeySeed}`));
	return crypto.subtle.importKey("raw", digest, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function encryptCachedGrant(grant: GrantPayload, key: CryptoKey) {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, textEncoder.encode(JSON.stringify(grant)));
	return {
		grantIv: bytesToBase64Url(iv),
		grantCiphertext: bytesToBase64Url(new Uint8Array(ciphertext)),
	};
}

async function decryptCachedGrant(entry: GrantCacheEntry, key: CryptoKey) {
	const plaintext = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: base64UrlToBytes(entry.grantIv) },
		key,
		base64UrlToBytes(entry.grantCiphertext),
	);
	return JSON.parse(textDecoder.decode(plaintext)) as GrantPayload;
}

function cacheResourceKeys(refs: string[], resourceRequests?: ApprovalRequestCreate["resourceRequests"]) {
	const keys = new Set(refs.map((ref) => `secret:${ref}`));
	for (const request of resourceRequests ?? []) {
		if (request.type === "secret") keys.add(`secret:${request.ref}`);
		else if (request.type === "oauth_token") keys.add(`oauth:${request.providerId}:${request.connectionName ?? ""}:${request.env ?? ""}:${request.scopes.slice().sort().join(",")}`);
		else keys.add(`browser-session:${request.resourceRef}:${request.access}`);
	}
	return [...keys].sort();
}

function cachedGrantCovers(grant: GrantPayload, refs: string[], resourceRequests?: ApprovalRequestCreate["resourceRequests"]) {
	const secrets = grant.secrets ?? {};
	if (refs.some((ref) => secrets[ref] === undefined)) return false;
	for (const request of resourceRequests ?? []) {
		if (request.type === "browser_session") return false;
		if (request.type !== "oauth_token") continue;
		if (!request.env) return false;
		const token = grant.oauthTokens?.[request.env];
		if (!token || token.providerId !== request.providerId) return false;
		if (request.connectionName && token.connectionName !== request.connectionName) return false;
		if (request.scopes.some((scope) => !token.scopes.includes(scope))) return false;
		if (token.expiresAt && Date.parse(token.expiresAt) <= Date.now()) return false;
	}
	return true;
}

async function findCachedGrant(input: {
	workerUrl: string;
	deviceId: string;
	refs: string[];
	resourceRequests?: ApprovalRequestCreate["resourceRequests"];
	config: Config;
}) {
	const cache = await readGrantCache();
	const now = Date.now();
	const activeEntries = cache.entries.filter((entry) => Date.parse(entry.expiresAt) > now);
	if (activeEntries.length !== cache.entries.length) await writeGrantCache({ version: 2, entries: activeEntries });
	const key = await deriveGrantCacheKey(input.config);
	const requestedKeys = cacheResourceKeys(input.refs, input.resourceRequests);
	for (const entry of activeEntries) {
		if (entry.workerUrl !== input.workerUrl || entry.deviceId !== input.deviceId) continue;
		if (requestedKeys.some((resourceKey) => !entry.resourceKeys.includes(resourceKey))) continue;
		try {
			const grant = await decryptCachedGrant(entry, key);
			if (cachedGrantCovers(grant, input.refs, input.resourceRequests)) return { entry, grant };
		} catch {
			// Ignore stale cache entries that cannot be decrypted with the current device key.
		}
	}
	return null;
}

async function saveCachedGrant(entry: GrantCacheEntry) {
	if (Date.parse(entry.expiresAt) <= Date.now()) return;
	const cache = await readGrantCache();
	const nextEntries = cache.entries.filter((current) => {
		if (Date.parse(current.expiresAt) <= Date.now()) return false;
		if (current.workerUrl !== entry.workerUrl || current.deviceId !== entry.deviceId) return true;
		return current.resourceKeys.join("\n") !== entry.resourceKeys.join("\n");
	});
	nextEntries.push(entry);
	await writeGrantCache({ version: 2, entries: nextEntries });
}

function openBrowser(url: string) {
	const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
	const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
	const child = spawn(command, args, { stdio: "ignore", detached: true });
	child.unref();
}

async function runCommand(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
	return await new Promise<void>((resolve, reject) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env,
			stdio: "inherit",
		});
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (code === 0) {
				resolve();
				return;
			}
			reject(new Error(`${command} ${args.join(" ")} failed${signal ? ` with signal ${signal}` : ` with exit code ${code}`}.`));
		});
	});
}

async function runChild(command: string, args: string[], env: NodeJS.ProcessEnv) {
	return await new Promise<number>((resolve, reject) => {
		const child = spawn(command, args, {
			env,
			stdio: "inherit",
		});
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (signal) {
				reject(new Error(`${command} exited with signal ${signal}.`));
				return;
			}
			resolve(code ?? 1);
		});
	});
}

async function readCloudflareApi<T>(path: string, accessToken: string, init: RequestInit = {}) {
	type CloudflareApiResult = {
		response: Response;
		body: {
			success: boolean;
			errors?: Array<{ code: number; message: string }>;
			result: T;
		};
	};
	const initialAccessToken = await resolveCloudflareAccessToken(accessToken);
	const { response, body } = await retryCloudflareAuthentication<CloudflareApiResult>({
		accessToken: initialAccessToken,
		request: async (requestAccessToken) => {
			const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
				...init,
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${requestAccessToken}`,
					...(init.headers ?? {}),
				},
			});
			const body = (await response.json()) as CloudflareApiResult["body"];
			return { response, body };
		},
		isAuthenticationError: ({ response, body }) => isCloudflareAuthenticationError(response.status, body.errors),
		refresh: (failedAccessToken) => resolveCloudflareAccessToken(failedAccessToken, true),
	});
	if (!response.ok || !body.success) {
		const message = body.errors?.map((error) => error.message).join("; ") || `Cloudflare API returned ${response.status}`;
		throw new Error(message);
	}
	return body.result;
}

async function resolveCloudflareAccessToken(accessToken: string, forceRefresh = false) {
	if (process.env.SICKRAT_CF_ACCESS_TOKEN) return accessToken;
	const config = await readConfig();
	const stored = config.cloudflare;
	if (!stored) return accessToken;
	if (forceRefresh && stored.accessToken !== accessToken) return stored.accessToken;
	if (!forceRefresh && !shouldRefreshCloudflareOAuth(stored)) return stored.accessToken;
	if (!cloudflareRefreshPromise) {
		cloudflareRefreshPromise = (async () => {
			const latestConfig = await readConfig();
			const latest = latestConfig.cloudflare;
			if (!latest) throw new Error("Cloudflare is not logged in. Run sickrat login first.");
			if (forceRefresh && latest.accessToken !== accessToken) return latest.accessToken;
			const refreshed = await refreshCloudflareOAuth(latest);
			await writeConfig({ ...latestConfig, cloudflare: refreshed });
			console.error("Refreshed Cloudflare login.");
			return refreshed.accessToken;
		})().finally(() => {
			cloudflareRefreshPromise = null;
		});
	}
	return cloudflareRefreshPromise;
}

async function queryD1<T>(accountId: string, accessToken: string, databaseId: string, sql: string, params: unknown[] = []) {
	const result = await readCloudflareApi<D1QueryResult<T>[] | D1QueryResult<T>>(
		`/accounts/${accountId}/d1/database/${databaseId}/query`,
		accessToken,
		{
			method: "POST",
			body: JSON.stringify({ sql, params }),
		},
	);
	const first = Array.isArray(result) ? result[0] : result;
	if (first?.success === false) throw new Error(`D1 query failed: ${sql}`);
	return first?.results ?? [];
}

async function execD1(accountId: string, accessToken: string, databaseId: string, sql: string, params: unknown[] = []) {
	await queryD1(accountId, accessToken, databaseId, sql, params);
}

async function ensureCloudflareConfig() {
	const config = await readConfig();
	const envAccessToken = process.env.SICKRAT_CF_ACCESS_TOKEN;
	if (envAccessToken && config.cloudflare) {
		return { config, cloudflare: { ...config.cloudflare, accessToken: envAccessToken } };
	}
	if (!config.cloudflare?.accessToken) {
		throw new Error("Cloudflare is not logged in. Run sickrat login first.");
	}
	const accessToken = await resolveCloudflareAccessToken(config.cloudflare.accessToken);
	const latestConfig = accessToken === config.cloudflare.accessToken ? config : await readConfig();
	return { config: latestConfig, cloudflare: latestConfig.cloudflare! };
}

async function cloudflareLogin(args: string[]) {
	const clientId = getArgValue(args, "--client-id") ?? process.env.SICKRAT_CF_CLIENT_ID ?? defaultCloudflareClientId;
	const port = Number(getArgValue(args, "--port") ?? process.env.SICKRAT_CF_CALLBACK_PORT ?? "8977");
	if (!Number.isInteger(port) || port <= 0) throw new Error("Callback port must be a positive integer.");

	const redirectUri = `http://127.0.0.1:${port}/callback`;
	const state = randomBase64Url(24);
	const codeVerifier = randomBase64Url(72);
	const codeChallenge = await sha256Base64Url(codeVerifier);
	const scopes = cloudflareProvisioningScopes;

	const authUrl = new URL("https://dash.cloudflare.com/oauth2/auth");
	authUrl.searchParams.set("response_type", "code");
	authUrl.searchParams.set("client_id", clientId);
	authUrl.searchParams.set("redirect_uri", redirectUri);
	authUrl.searchParams.set("scope", scopes.join(" "));
	authUrl.searchParams.set("state", state);
	authUrl.searchParams.set("code_challenge", codeChallenge);
	authUrl.searchParams.set("code_challenge_method", "S256");

	const code = await new Promise<string>((resolve, reject) => {
		let heartbeat: NodeJS.Timeout | null = null;
		const stopHeartbeat = () => {
			if (heartbeat) clearInterval(heartbeat);
			heartbeat = null;
		};
		const server = createServer((request, response) => {
			const requestUrl = new URL(request.url ?? "/", redirectUri);
			if (requestUrl.pathname !== "/callback") {
				response.writeHead(404);
				response.end("Not found");
				return;
			}

			const error = requestUrl.searchParams.get("error");
			if (error) {
				response.writeHead(400, { "content-type": "text/plain" });
				response.end(`Cloudflare login failed: ${error}`);
				server.close();
				stopHeartbeat();
				reject(new Error(requestUrl.searchParams.get("error_description") ?? error));
				return;
			}

			if (requestUrl.searchParams.get("state") !== state) {
				response.writeHead(400, { "content-type": "text/plain" });
				response.end("Invalid OAuth state.");
				server.close();
				stopHeartbeat();
				reject(new Error("Cloudflare login returned an invalid OAuth state."));
				return;
			}

			const nextCode = requestUrl.searchParams.get("code");
			if (!nextCode) {
				response.writeHead(400, { "content-type": "text/plain" });
				response.end("Missing OAuth code.");
				server.close();
				stopHeartbeat();
				reject(new Error("Cloudflare login did not return an authorization code."));
				return;
			}

			response.writeHead(200, { "content-type": "text/plain" });
			response.end("Cloudflare login complete. You can return to your terminal.");
			server.close();
			stopHeartbeat();
			resolve(nextCode);
		});

		server.once("error", (error) => {
			stopHeartbeat();
			reject(error);
		});
		server.listen(port, "127.0.0.1", () => {
			console.error(`Opening Cloudflare login in your browser...`);
			console.error(`Cloudflare login URL: ${authUrl.toString()}`);
			console.error(`Callback: ${redirectUri}`);
			openBrowser(authUrl.toString());
			console.error("Waiting for browser authorization...");
			heartbeat = setInterval(() => {
				console.error(`Still waiting for Cloudflare authorization. If the browser did not open, use: ${authUrl.toString()}`);
			}, 10_000);
		});
	});

	const tokenResponse = await fetch("https://dash.cloudflare.com/oauth2/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			client_id: clientId,
			redirect_uri: redirectUri,
			code_verifier: codeVerifier,
		}),
	});
	const token = (await tokenResponse.json()) as {
		access_token?: string;
		refresh_token?: string;
		expires_in?: number;
		scope?: string;
		token_type?: string;
		error?: string;
		error_description?: string;
	};
	if (!tokenResponse.ok || !token.access_token) {
		throw new Error(token.error_description ?? token.error ?? `Cloudflare token exchange returned ${tokenResponse.status}`);
	}

	const config = await readConfig();
	await writeConfig({
		...config,
		cloudflare: {
			clientId,
			accessToken: token.access_token,
			refreshToken: token.refresh_token,
			expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : undefined,
			scope: token.scope,
			tokenType: token.token_type ?? "bearer",
			loggedInAt: new Date().toISOString(),
		},
	});
	console.error("Cloudflare login saved.");
}

async function chooseCloudflareAccount(accessToken: string, preferredAccountId?: string | null) {
	const accounts = await readCloudflareApi<CloudflareAccount[]>("/accounts?per_page=50", accessToken);
	if (preferredAccountId) {
		const selected = accounts.find((account) => account.id === preferredAccountId);
		if (!selected) throw new Error(`Cloudflare account not found or not accessible: ${preferredAccountId}`);
		return selected;
	}
	if (accounts.length === 0) throw new Error("No Cloudflare accounts were returned for this login.");
	if (accounts.length === 1) return accounts[0];

	if (!process.stdin.isTTY) {
		throw new Error(
			`Multiple Cloudflare accounts are available. Re-run with --account-id. Options: ${accounts
				.map((account) => `${account.name}=${account.id}`)
				.join(", ")}`,
		);
	}

	console.error("Select a Cloudflare account:");
	accounts.forEach((account, index) => {
		console.error(`  ${index + 1}. ${account.name} (${account.id})`);
	});
	const readline = createInterface({ input: process.stdin, output: process.stderr });
	try {
		const answer = await readline.question("Account number: ");
		const index = Number(answer.trim()) - 1;
		const selected = accounts[index];
		if (!selected) throw new Error("Invalid account selection.");
		return selected;
	} finally {
		readline.close();
	}
}

function normalizeVaultName(name: string | undefined) {
	const value = name?.trim() || "default";
	const slug = value.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
	if (!slug) throw new Error("Vault name must contain at least one letter or number.");
	return { name: value, slug };
}

function getVaultResourceNames(vaultName: string | undefined) {
	const vault = normalizeVaultName(vaultName);
	const r2Name = `sickrat-${vault.slug}-browser-sessions`.slice(0, 63).replace(/-+$/g, "");
	return {
		...vault,
		d1Name: `sickrat-${vault.slug}-vault`,
		r2Name,
		scriptName: `sickrat-${vault.slug}`,
	};
}

function createVaultManifest(input: {
	vault: ConfiguredVault;
	version: string;
	fromVersion?: string;
	migrationsApplied?: string[];
	lastUpdateStartedAt?: string;
}) {
	const finishedAt = new Date().toISOString();
	return {
		manifestVersion: 1,
		vaultName: input.vault.name,
		slug: input.vault.slug,
		sickratVersion: input.version,
		artifactVersion: input.version,
		schemaVersion: 2,
		workerScriptName: input.vault.scriptName,
		workerUrl: input.vault.workerUrl,
		resources: {
			d1: {
				databaseName: input.vault.d1Name,
				databaseId: input.vault.d1Id,
			},
			r2: {
				bucketName: input.vault.r2Name ?? getVaultResourceNames(input.vault.name).r2Name,
				binding: "BROWSER_SESSION_ARTIFACTS",
			},
			worker: {
				scriptName: input.vault.scriptName,
				workersDevUrl: input.vault.workerUrl,
			},
			durableObjects: [{ binding: "APPROVAL_HUB", className: "ApprovalHub" }],
			vars: ["SICKRAT_VERSION", "SICKRAT_VAULT_NAME", "SICKRAT_DEPLOYED_BY", "VAPID_PUBLIC_KEY"],
			secrets: ["VAPID_PRIVATE_KEY"],
		},
		migrationsApplied: input.migrationsApplied ?? ["0001_manifest", "0002_browser_sessions"],
		lastUpdate: input.fromVersion
			? {
					startedAt: input.lastUpdateStartedAt ?? finishedAt,
					finishedAt,
					fromVersion: input.fromVersion,
					toVersion: input.version,
				}
			: null,
	} satisfies VaultManifest;
}

async function ensureManifestTables(vault: ConfiguredVault, accessToken: string) {
	await execD1(
		vault.accountId,
		accessToken,
		vault.d1Id,
		"CREATE TABLE IF NOT EXISTS sickrat_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)",
	);
	await execD1(
		vault.accountId,
		accessToken,
		vault.d1Id,
		"CREATE TABLE IF NOT EXISTS sickrat_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL, sickrat_version TEXT NOT NULL)",
	);
	await execD1(
		vault.accountId,
		accessToken,
		vault.d1Id,
		"CREATE TABLE IF NOT EXISTS sickrat_update_locks (id TEXT PRIMARY KEY, owner TEXT NOT NULL, started_at TEXT NOT NULL, expires_at TEXT NOT NULL, from_version TEXT NOT NULL, to_version TEXT NOT NULL, last_completed_step TEXT)",
	);
}

async function ensureBrowserSessionTables(accountId: string, accessToken: string, d1Id: string) {
	await execD1(
		accountId,
		accessToken,
		d1Id,
		`CREATE TABLE IF NOT EXISTS browser_sessions (
			id TEXT PRIMARY KEY,
			resource_ref TEXT NOT NULL UNIQUE,
			artifact_object_key TEXT NOT NULL UNIQUE,
			artifact_etag TEXT,
			artifact_bytes INTEGER,
			wrapped_data_key TEXT NOT NULL,
			wrapped_data_key_iv TEXT NOT NULL,
			wrapped_data_key_kdf TEXT NOT NULL,
			encryption_algorithm TEXT NOT NULL,
			state TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			last_validated_at TEXT,
			expected_expires_at TEXT
		)`,
	);
	await execD1(
		accountId,
		accessToken,
		d1Id,
		`CREATE TABLE IF NOT EXISTS browser_session_leases (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			request_id TEXT NOT NULL UNIQUE,
			device_id TEXT NOT NULL,
			base_etag TEXT,
			access TEXT NOT NULL,
			capability_hash TEXT NOT NULL UNIQUE,
			expires_at TEXT NOT NULL,
			created_at TEXT NOT NULL,
			downloaded_at TEXT,
			consumed_at TEXT,
			safe_reason_code TEXT,
			writer_slot TEXT,
			FOREIGN KEY(session_id) REFERENCES browser_sessions(id)
		)`,
	);
	await execD1(accountId, accessToken, d1Id, "CREATE INDEX IF NOT EXISTS browser_sessions_state_idx ON browser_sessions(state, updated_at)");
	await execD1(accountId, accessToken, d1Id, "CREATE INDEX IF NOT EXISTS browser_session_leases_active_idx ON browser_session_leases(session_id, expires_at, consumed_at)");
	const leaseColumns = await queryD1<{ name: string }>(accountId, accessToken, d1Id, "PRAGMA table_info(browser_session_leases)");
	if (!leaseColumns.some((column) => column.name === "writer_slot")) {
		await execD1(accountId, accessToken, d1Id, "ALTER TABLE browser_session_leases ADD COLUMN writer_slot TEXT");
	}
	await execD1(accountId, accessToken, d1Id, "CREATE UNIQUE INDEX IF NOT EXISTS browser_session_single_writer_idx ON browser_session_leases(writer_slot) WHERE writer_slot IS NOT NULL");
}

async function readRemoteManifest(vault: ConfiguredVault, accessToken: string) {
	await ensureManifestTables(vault, accessToken);
	const rows = await queryD1<{ value: string }>(
		vault.accountId,
		accessToken,
		vault.d1Id,
		"SELECT value FROM sickrat_meta WHERE key = ? LIMIT 1",
		["deployment_manifest"],
	);
	if (!rows[0]?.value) return null;
	return JSON.parse(rows[0].value) as VaultManifest;
}

async function writeRemoteManifest(vault: ConfiguredVault, accessToken: string, manifest: VaultManifest) {
	await ensureManifestTables(vault, accessToken);
	await execD1(
		vault.accountId,
		accessToken,
		vault.d1Id,
		`INSERT INTO sickrat_meta (key, value, updated_at)
		 VALUES (?, ?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		["deployment_manifest", JSON.stringify(manifest), new Date().toISOString()],
	);
	for (const migration of manifest.migrationsApplied) {
		await execD1(
			vault.accountId,
			accessToken,
			vault.d1Id,
			`INSERT INTO sickrat_migrations (id, applied_at, sickrat_version)
			 VALUES (?, ?, ?)
			 ON CONFLICT(id) DO NOTHING`,
			[migration, new Date().toISOString(), manifest.sickratVersion],
		);
	}
}

async function acquireUpdateLock(vault: ConfiguredVault, accessToken: string, fromVersion: string, toVersion: string, forceUnlock: boolean) {
	await ensureManifestTables(vault, accessToken);
	const now = new Date();
	const existing = await queryD1<{ id: string; owner: string; expires_at: string; last_completed_step: string | null }>(
		vault.accountId,
		accessToken,
		vault.d1Id,
		"SELECT id, owner, expires_at, last_completed_step FROM sickrat_update_locks WHERE id = ? LIMIT 1",
		["vault-update"],
	);
	if (existing[0] && Date.parse(existing[0].expires_at) > now.getTime() && !forceUnlock) {
		throw new Error(
			`Vault update is already locked by ${existing[0].owner} until ${existing[0].expires_at}. Re-run with --force-unlock only if that update is abandoned.`,
		);
	}
	if (existing[0] && forceUnlock) {
		await execD1(vault.accountId, accessToken, vault.d1Id, "DELETE FROM sickrat_update_locks WHERE id = ?", ["vault-update"]);
	}
	const owner = `${hostname()}:${process.pid}`;
	const startedAt = now.toISOString();
	const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
	await execD1(
		vault.accountId,
		accessToken,
		vault.d1Id,
		`INSERT INTO sickrat_update_locks (id, owner, started_at, expires_at, from_version, to_version, last_completed_step)
		 VALUES (?, ?, ?, ?, ?, ?, NULL)
		 ON CONFLICT(id) DO UPDATE SET
			owner = excluded.owner,
			started_at = excluded.started_at,
			expires_at = excluded.expires_at,
			from_version = excluded.from_version,
			to_version = excluded.to_version,
			last_completed_step = NULL`,
		["vault-update", owner, startedAt, expiresAt, fromVersion, toVersion],
	);
	return { owner, startedAt };
}

async function markUpdateStep(vault: ConfiguredVault, accessToken: string, step: string) {
	await execD1(
		vault.accountId,
		accessToken,
		vault.d1Id,
		"UPDATE sickrat_update_locks SET last_completed_step = ? WHERE id = ?",
		[step, "vault-update"],
	);
}

async function releaseUpdateLock(vault: ConfiguredVault, accessToken: string) {
	await execD1(vault.accountId, accessToken, vault.d1Id, "DELETE FROM sickrat_update_locks WHERE id = ?", ["vault-update"]);
}

async function waitForVaultVersion(workerUrl: string, expectedVersion: string) {
	let observedVersion = "unavailable";
	for (let attempt = 0; attempt < 15; attempt += 1) {
		try {
			const response = await fetch(`${workerUrl}/api/capabilities?deployment-check=${Date.now()}`, {
				headers: { "cache-control": "no-cache" },
			});
			if (response.ok) {
				const capabilities = (await response.json()) as { vault?: { version?: string } };
				observedVersion = capabilities.vault?.version ?? "missing";
				if (observedVersion === expectedVersion) return;
			}
		} catch {
			observedVersion = "unavailable";
		}
		await new Promise((resolve) => setTimeout(resolve, 1_000));
	}
	throw new Error(`Updated Worker health check expected ${expectedVersion}, but the live vault reported ${observedVersion}.`);
}

async function ensureD1Database(accountId: string, accessToken: string, databaseName: string) {
	const databases = await readCloudflareApi<CloudflareD1Database[]>(
		`/accounts/${accountId}/d1/database?name=${encodeURIComponent(databaseName)}&per_page=50`,
		accessToken,
	);
	const existing = databases.find((database) => database.name === databaseName);
	if (existing) return { database: existing, created: false };

	const database = await readCloudflareApi<CloudflareD1Database>(`/accounts/${accountId}/d1/database`, accessToken, {
		method: "POST",
		body: JSON.stringify({ name: databaseName }),
	});
	return { database, created: true };
}

async function ensureR2Bucket(accountId: string, accessToken: string, bucketName: string) {
	const listed = await readCloudflareApi<{ buckets?: CloudflareR2Bucket[] }>(
		`/accounts/${accountId}/r2/buckets?per_page=1000`,
		accessToken,
	);
	const existing = listed.buckets?.find((bucket) => bucket.name === bucketName);
	if (existing) return { bucket: existing, created: false };
	const bucket = await readCloudflareApi<CloudflareR2Bucket>(
		`/accounts/${accountId}/r2/buckets`,
		accessToken,
		{
			method: "POST",
			body: JSON.stringify({ name: bucketName }),
		},
	);
	return { bucket, created: true };
}

function base64UrlToBase64(value: string) {
	const padding = "=".repeat((4 - (value.length % 4)) % 4);
	return `${value}${padding}`.replace(/-/g, "+").replace(/_/g, "/");
}

async function generateVapidKeys() {
	const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
	const publicKey = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
	const privateKey = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
	if (!publicKey.x || !publicKey.y || !privateKey.d) throw new Error("Failed to generate VAPID key material.");

	const x = Buffer.from(base64UrlToBase64(publicKey.x), "base64");
	const y = Buffer.from(base64UrlToBase64(publicKey.y), "base64");
	return {
		publicKey: bytesToBase64Url(new Uint8Array(Buffer.concat([Buffer.from([0x04]), x, y]))),
		privateKey: privateKey.d,
	};
}

async function readWorkersSubdomain(accountId: string, accessToken: string) {
	try {
		const result = await readCloudflareApi<CloudflareWorkersSubdomain>(`/accounts/${accountId}/workers/subdomain`, accessToken);
		return result.subdomain ?? null;
	} catch {
		return null;
	}
}

async function readWorkerMigrationTag(accountId: string, accessToken: string, scriptName: string) {
	try {
		const scripts = await readCloudflareApi<CloudflareWorkerScriptSummary[]>(`/accounts/${accountId}/workers/scripts`, accessToken);
		return scripts.find((script) => script.id === scriptName)?.migration_tag ?? null;
	} catch {
		return null;
	}
}

async function enableWorkerSubdomain(accountId: string, accessToken: string, scriptName: string) {
	await readCloudflareApi<unknown>(`/accounts/${accountId}/workers/scripts/${scriptName}/subdomain`, accessToken, {
		method: "POST",
		body: JSON.stringify({ enabled: true }),
	});
}

function contentTypeForPath(path: string) {
	const extension = extname(path).toLowerCase();
	switch (extension) {
		case ".html":
			return "text/html; charset=utf-8";
		case ".js":
		case ".mjs":
			return "text/javascript; charset=utf-8";
		case ".css":
			return "text/css; charset=utf-8";
		case ".json":
		case ".webmanifest":
			return "application/json; charset=utf-8";
		case ".svg":
			return "image/svg+xml";
		case ".png":
			return "image/png";
		case ".jpg":
		case ".jpeg":
			return "image/jpeg";
		case ".ico":
			return "image/x-icon";
		case ".txt":
			return "text/plain; charset=utf-8";
		default:
			return "application/null";
	}
}

async function listAssetFiles(clientDir: string) {
	const files: AssetFile[] = [];

	async function walk(directory: string) {
		const entries = await readdir(directory, { withFileTypes: true });
		for (const entry of entries) {
			const filePath = join(directory, entry.name);
			if (entry.isDirectory()) {
				await walk(filePath);
				continue;
			}
			if (!entry.isFile()) continue;

			const relativePath = relative(clientDir, filePath).replace(/\\/g, "/");
			if (relativePath === ".assetsignore") continue;
			const bytes = await readFile(filePath);
			const extension = extname(relativePath).slice(1);
			const hash = createHash("sha256").update(bytes.toString("base64") + extension).digest("hex").slice(0, 32);
			files.push({
				manifestPath: `/${relativePath}`,
				filePath,
				hash,
				contentType: contentTypeForPath(relativePath),
			});
		}
	}

	await walk(clientDir);
	if (files.length === 0) throw new Error(`No web assets found in ${clientDir}.`);
	return files;
}

function createAssetManifest(files: AssetFile[]) {
	const manifest: AssetManifest = {};
	for (const file of files) {
		manifest[file.manifestPath] = {
			hash: file.hash,
			size: readFileSync(file.filePath).byteLength,
		};
	}
	return manifest;
}

async function uploadVaultAssets(input: {
	accessToken: string;
	accountId: string;
	scriptName: string;
	clientDir: string;
}) {
	const files = await listAssetFiles(input.clientDir);
	const manifest = createAssetManifest(files);
	const session = await readCloudflareApi<AssetUploadSession>(
		`/accounts/${input.accountId}/workers/scripts/${input.scriptName}/assets-upload-session`,
		input.accessToken,
		{
			method: "POST",
			body: JSON.stringify({ manifest }),
		},
	);

	if (!session.jwt) throw new Error("Cloudflare did not return an asset upload token.");
	if (session.buckets.flat().length === 0) return session.jwt;

	const filesByHash = new Map(files.map((file) => [file.hash, file]));
	let completionJwt = "";
	for (const bucket of session.buckets) {
		const formData = new FormData();
		for (const hash of bucket) {
			const file = filesByHash.get(hash);
			if (!file) throw new Error(`Cloudflare requested unknown asset hash ${hash}.`);
			formData.append(hash, new Blob([(await readFile(file.filePath)).toString("base64")], { type: file.contentType }), hash);
		}

		const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${input.accountId}/workers/assets/upload?base64=true`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${session.jwt}`,
			},
			body: formData,
		});
		const body = (await response.json().catch(() => null)) as {
			success?: boolean;
			result?: { jwt?: string };
			errors?: Array<{ message: string }>;
		} | null;
		if (!response.ok || !body?.success) {
			const message = body?.errors?.map((error) => error.message).join("; ") || `Cloudflare asset upload returned HTTP ${response.status}`;
			throw new Error(message);
		}
		if (body.result?.jwt) completionJwt = body.result.jwt;
	}

	if (!completionJwt) throw new Error("Cloudflare asset upload completed without returning a completion token.");
	return completionJwt;
}

async function uploadVaultWorker(input: {
	accessToken: string;
	accountId: string;
	scriptName: string;
	d1Id: string;
	r2Name: string;
	vaultName: string;
	sickratVersion: string;
	vapidPublicKey: string;
	vapidPrivateKey: string;
	assetsJwt: string;
	workerDir: string;
}) {
	const workerPath = join(input.workerDir, "index.js");
	const workerSource = await readFile(workerPath);
	const migrationTag = await readWorkerMigrationTag(input.accountId, input.accessToken, input.scriptName);
	// Preserve optional APNs secrets without reading their values. Existing
	// secrets are inherited explicitly; a first deployment has none to inherit.
	const existingSecrets = migrationTag ? await readCloudflareApi<Array<{name:string}>>(
		`/accounts/${input.accountId}/workers/scripts/${input.scriptName}/secrets`, input.accessToken,
	) : [];
	const apnsNames = new Set(["APNS_TEAM_ID", "APNS_KEY_ID", "APNS_PRIVATE_KEY", "APNS_TOPIC", "APNS_ENVIRONMENT", "APNS_ENROLLMENT_SECRET"]);
	const metadata = {
		main_module: "index.js",
		compatibility_date: "2026-06-06",
		compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
		assets: {
			jwt: input.assetsJwt,
			config: {
				not_found_handling: "single-page-application",
				run_worker_first: ["/api/*", "/oauth/callback/*"],
			},
		},
		bindings: [
			{ name: "ASSETS", type: "assets" },
			{ name: "DB", type: "d1", id: input.d1Id },
			{ name: "BROWSER_SESSION_ARTIFACTS", type: "r2_bucket", bucket_name: input.r2Name },
			{ name: "APPROVAL_HUB", type: "durable_object_namespace", class_name: "ApprovalHub" },
			{ name: "VAPID_PUBLIC_KEY", type: "plain_text", text: input.vapidPublicKey },
			{ name: "VAPID_PRIVATE_KEY", type: "secret_text", text: input.vapidPrivateKey },
			...existingSecrets.filter(secret => apnsNames.has(secret.name)).map(secret => ({name: secret.name, type: "inherit"})),
			{ name: "SICKRAT_VAULT_NAME", type: "plain_text", text: input.vaultName },
			{ name: "SICKRAT_DEPLOYED_BY", type: "plain_text", text: "sickrat-cli" },
			{ name: "SICKRAT_VERSION", type: "plain_text", text: input.sickratVersion },
		],
		...(migrationTag === "v1"
			? {}
			: {
					migrations: {
						...(migrationTag ? { old_tag: migrationTag } : {}),
						new_tag: "v1",
						steps: [{ new_sqlite_classes: ["ApprovalHub"] }],
					},
				}),
		observability: {
			enabled: true,
		},
	};

	const formData = new FormData();
	formData.set("metadata", JSON.stringify(metadata));
	formData.append("index.js", new Blob([workerSource], { type: "application/javascript+module" }), "index.js");

	const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${input.accountId}/workers/scripts/${input.scriptName}`, {
		method: "PUT",
		headers: {
			authorization: `Bearer ${input.accessToken}`,
		},
		body: formData,
	});
	const body = (await response.json().catch(() => null)) as {
		success?: boolean;
		errors?: Array<{ message: string }>;
	} | null;
	if (!response.ok || !body?.success) {
		const message = body?.errors?.map((error) => error.message).join("; ") || `Cloudflare Worker upload returned HTTP ${response.status}`;
		throw new Error(message);
	}
}

async function deployVaultWorker(input: {
	accessToken: string;
	accountId: string;
	scriptName: string;
	d1Id: string;
	r2Name: string;
	vaultName: string;
	version?: string;
	artifact?: WebArtifact;
	vapid?: { publicKey: string; privateKey: string };
}) {
	const accessToken = await resolveCloudflareAccessToken(input.accessToken);
	const version = input.version ?? cliVersion;
	const artifact = input.artifact ?? (await resolveWebArtifact());
	console.error("Preparing vault API and iOS handoff bundle...");
	if (artifact.build) await artifact.build();

	const vapid = input.vapid ?? (await generateVapidKeys());
	if (input.vapid) {
		console.error("Reusing vault VAPID keys...");
	} else {
		console.error("Generated vault-specific VAPID keys.");
	}
	console.error("Uploading vault handoff assets...");
	const assetsJwt = await uploadVaultAssets({
		accessToken,
		accountId: input.accountId,
		scriptName: input.scriptName,
		clientDir: artifact.clientDir,
	});

	console.error(`Deploying private vault Worker ${input.scriptName}...`);
	try {
		await uploadVaultWorker({
			accessToken,
			accountId: input.accountId,
			scriptName: input.scriptName,
			d1Id: input.d1Id,
			r2Name: input.r2Name,
			vaultName: input.vaultName,
			sickratVersion: version,
			vapidPublicKey: vapid.publicKey,
			vapidPrivateKey: vapid.privateKey,
			assetsJwt,
			workerDir: artifact.workerDir,
		});
		await enableWorkerSubdomain(input.accountId, accessToken, input.scriptName);
		return vapid;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const context = /migration|migrations|unmarshal/i.test(message)
			? "Worker deployment failed while applying Durable Object migration metadata"
			: "Worker deployment failed";
		throw new Error(`${context}: ${message}`);
	}
}

async function createVault(args: string[]) {
	const { cloudflare } = await ensureCloudflareConfig();
	const account = await chooseCloudflareAccount(cloudflare.accessToken, getArgValue(args, "--account-id"));
	const vaultArg = args.find((arg, index) => index > 0 && !arg.startsWith("--") && args[index - 1] !== "--account-id");
	const vault = getVaultResourceNames(vaultArg);

	console.error(`Creating Sickrat vault "${vault.name}" in ${account.name} (${account.id})...`);
	const d1 = await ensureD1Database(account.id, cloudflare.accessToken, vault.d1Name);
	console.log(`D1\t${d1.created ? "created" : "exists"}\t${d1.database.name}\t${d1.database.uuid}`);
	await ensureBrowserSessionTables(account.id, cloudflare.accessToken, d1.database.uuid);
	const r2 = await ensureR2Bucket(account.id, cloudflare.accessToken, vault.r2Name);
	console.log(`R2\t${r2.created ? "created" : "exists"}\t${r2.bucket.name}`);

	const vapid = await deployVaultWorker({
		accessToken: cloudflare.accessToken,
		accountId: account.id,
		scriptName: vault.scriptName,
		d1Id: d1.database.uuid,
		r2Name: r2.bucket.name,
		vaultName: vault.name,
		version: cliVersion,
	});

	const subdomain = await readWorkersSubdomain(account.id, cloudflare.accessToken);
	const workerUrl = subdomain ? `https://${vault.scriptName}.${subdomain}.workers.dev` : `https://${vault.scriptName}.workers.dev`;
	const qrPath = await writeVaultUrlQrCode(workerUrl, vault.slug);
	const config = await readConfig();
	const nextVault = {
		name: vault.name,
		slug: vault.slug,
		accountId: account.id,
		accountName: account.name,
		scriptName: vault.scriptName,
		d1Name: vault.d1Name,
		d1Id: d1.database.uuid,
		r2Name: r2.bucket.name,
		workerUrl,
		createdAt: new Date().toISOString(),
		vapidPublicKey: vapid.publicKey,
		vapidPrivateKey: vapid.privateKey,
	};
	await writeRemoteManifest(nextVault, cloudflare.accessToken, createVaultManifest({ vault: nextVault, version: cliVersion }));
	const otherVaults = (config.vaults ?? []).filter((existing) => existing.accountId !== account.id || existing.slug !== vault.slug);
	await writeConfig({
		...config,
		workerUrl,
		vaults: [...otherVaults, nextVault],
	});

	console.log(`Worker\tdeployed\t${vault.scriptName}`);
	console.log(`Vault URL\t${workerUrl}`);
	console.log(`Vault QR\t${qrPath}`);
	console.error(`Connect the iOS app to ${workerUrl}, secure its vault key, enable notifications, then run:`);
	console.error(`  sickrat pair ${workerUrl}`);
}

async function discoverConfiguredVaults(accessToken: string) {
	const accounts = await readCloudflareApi<CloudflareAccount[]>("/accounts?per_page=50", accessToken);
	const discovered: ConfiguredVault[] = [];
	for (const account of accounts) {
		const [scripts, databases, subdomain] = await Promise.all([
			readCloudflareApi<CloudflareWorkerScriptSummary[]>(`/accounts/${account.id}/workers/scripts`, accessToken).catch(() => []),
			readCloudflareApi<CloudflareD1Database[]>(`/accounts/${account.id}/d1/database?per_page=100`, accessToken).catch(() => []),
			readWorkersSubdomain(account.id, accessToken),
		]);
		for (const script of scripts.filter((candidate) => candidate.id.startsWith("sickrat-"))) {
			const slug = script.id.replace(/^sickrat-/, "");
			if (!slug) continue;
			const d1Name = `sickrat-${slug}-vault`;
			const database = databases.find((candidate) => candidate.name === d1Name);
			if (!database) continue;
			const workerUrl = subdomain ? `https://${script.id}.${subdomain}.workers.dev` : `https://${script.id}.workers.dev`;
			discovered.push({
				name: slug,
				slug,
				accountId: account.id,
				accountName: account.name,
				scriptName: script.id,
				d1Name,
				d1Id: database.uuid,
				r2Name: getVaultResourceNames(slug).r2Name,
				workerUrl,
				createdAt: script.created_on ?? database.created_at ?? new Date().toISOString(),
			});
		}
	}
	return discovered.sort((left, right) => left.scriptName.localeCompare(right.scriptName));
}

async function selectConfiguredVault(config: Config, accessToken: string, name?: string | null) {
	const vaults = config.vaults ?? [];
	if (name) {
		const normalized = normalizeVaultName(name);
		const selected = vaults.find((vault) => vault.slug === normalized.slug || vault.name === name || vault.scriptName === name);
		if (selected) return selected;
		const discovered = await discoverConfiguredVaults(accessToken);
		const discoveredSelected = discovered.find((vault) => vault.slug === normalized.slug || vault.name === name || vault.scriptName === name);
		if (discoveredSelected) return discoveredSelected;
		throw new Error(`Vault not found: ${name}`);
	}
	if (vaults.length > 0) {
		const selected = config.workerUrl ? vaults.find((vault) => vault.workerUrl === config.workerUrl) : null;
		return selected ?? vaults.at(-1) ?? vaults[0];
	}
	const discovered = await discoverConfiguredVaults(accessToken);
	if (discovered.length === 0) throw new Error("No Sickrat vaults found. Run sickrat vault create first.");
	if (discovered.length === 1) return discovered[0];
	throw new Error(`Multiple Sickrat vaults found. Re-run with a vault name: ${discovered.map((vault) => vault.name).join(", ")}`);
}

function compareSemver(a: string, b: string) {
	const left = a.replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
	const right = b.replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
	for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
		const delta = (left[index] ?? 0) - (right[index] ?? 0);
		if (delta !== 0) return delta;
	}
	return 0;
}

function releaseVersion(release: GitHubRelease) {
	return release.tag_name.replace(/^v/, "");
}

async function vaultStatus(args: string[]) {
	const { config, cloudflare } = await ensureCloudflareConfig();
	const vaultName = args.find((arg, index) => index > 1 && !arg.startsWith("-") && args[index - 1] !== "--account-id");
	const vault = await selectConfiguredVault(config, cloudflare.accessToken, vaultName);
	const manifest = await readRemoteManifest(vault, cloudflare.accessToken).catch((error) => {
		console.error(`Remote manifest unavailable: ${error instanceof Error ? error.message : String(error)}`);
		return null;
	});
	const capabilities = await fetch(`${vault.workerUrl}/api/capabilities`).then((response) => response.json()).catch(() => null) as
		| { vault?: { version?: string; name?: string; deployedBy?: string }; database?: { configured?: boolean }; push?: { configured?: boolean } }
		| null;
	const latest = await fetchLatestRelease().catch(() => null);
	const currentVersion = manifest?.sickratVersion ?? capabilities?.vault?.version ?? "unknown";
	const latestVersion = latest ? releaseVersion(latest) : "unknown";
	console.log(`Vault\t${vault.name}`);
	console.log(`URL\t${vault.workerUrl}`);
	console.log(`Account\t${vault.accountName}\t${vault.accountId}`);
	console.log(`Worker\t${vault.scriptName}`);
	console.log(`D1\t${vault.d1Name}\t${vault.d1Id}`);
	console.log(`R2\t${vault.r2Name ?? getVaultResourceNames(vault.name).r2Name}`);
	console.log(`Current\t${currentVersion}`);
	console.log(`Latest\t${latestVersion}`);
	console.log(`Manifest\t${manifest ? "present" : "missing"}`);
	console.log(`Push\t${capabilities?.push?.configured ? "configured" : "unknown"}`);
	console.log(`Database\t${capabilities?.database?.configured ? "configured" : "unknown"}`);
	if (latest && currentVersion !== "unknown") {
		console.log(`Update\t${compareSemver(currentVersion, latestVersion) < 0 ? "available" : "not-needed"}`);
	}
}

function platformReleaseAssetName() {
	const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : process.arch;
	if (process.platform === "darwin") return `sickrat-darwin-${arch}`;
	if (process.platform === "linux") return `sickrat-linux-${arch}`;
	throw new Error(`Sickrat self-update does not support this platform yet: ${process.platform}/${process.arch}`);
}

async function selfUpdate(args: string[]) {
	const yes = args.includes("--yes");
	const release = await fetchLatestRelease();
	const latestVersion = releaseVersion(release);
	if (compareSemver(cliVersion, latestVersion) >= 0) {
		console.log(`Sickrat CLI is current (${cliVersion}).`);
		return;
	}
	const assetName = platformReleaseAssetName();
	if (!release.assets.some((asset) => asset.name === assetName)) throw new Error(`Release ${release.tag_name} does not include ${assetName}.`);
	const currentPath = process.execPath;
	await stat(currentPath).catch(() => {
		throw new Error(`Cannot stat current executable: ${currentPath}`);
	});
	if (!yes && process.stdin.isTTY) {
		const readline = createInterface({ input: process.stdin, output: process.stderr });
		try {
			const answer = await readline.question(`Update Sickrat CLI ${cliVersion} -> ${latestVersion} at ${currentPath}? [y/N] `);
			if (!/^y(es)?$/i.test(answer.trim())) {
				console.error("Self-update cancelled.");
				return;
			}
		} finally {
			readline.close();
		}
	}
	const tempDir = await mkdtemp(join(tmpdir(), "sickrat-self-update-"));
	const nextPath = join(tempDir, assetName);
	const backupPath = `${currentPath}.bak-${Date.now()}`;
	try {
		console.error(`Downloading ${assetName} from ${release.tag_name}...`);
		await downloadVerifiedReleaseAsset(release.tag_name, assetName, nextPath);
		await chmod(nextPath, 0o755);
		const versionCheck = await new Promise<string>((resolve, reject) => {
			const child = spawn(nextPath, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
			let output = "";
			child.stdout?.on("data", (chunk) => (output += chunk.toString()));
			child.once("error", reject);
			child.once("exit", (code) => (code === 0 ? resolve(output.trim()) : reject(new Error("Downloaded binary failed --version check."))));
		});
		if (versionCheck !== latestVersion) throw new Error(`Downloaded binary reports ${versionCheck}, expected ${latestVersion}.`);
		await rename(currentPath, backupPath);
		try {
			await rename(nextPath, currentPath);
		} catch (error) {
			await rename(backupPath, currentPath).catch(() => undefined);
			throw error;
		}
		await rm(backupPath, { force: true });
		console.log(`Updated Sickrat CLI to ${latestVersion}.`);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

async function vaultUpdate(args: string[]) {
	const { config, cloudflare } = await ensureCloudflareConfig();
	const dryRun = args.includes("--dry-run");
	const yes = args.includes("--yes") || dryRun;
	const forceUnlock = args.includes("--force-unlock");
	const vaultName = args.find((arg, index) => index > 1 && !arg.startsWith("-") && !["--account-id"].includes(args[index - 1]));
	const vault = await selectConfiguredVault(config, cloudflare.accessToken, vaultName);
	const release = await fetchLatestRelease();
	const targetVersion = releaseVersion(release);
	const existingManifest = await readRemoteManifest(vault, cloudflare.accessToken).catch(() => null);
	const currentVersion = existingManifest?.sickratVersion ?? "unknown";
	const needsVersionUpdate = currentVersion === "unknown" || compareSemver(currentVersion, targetVersion) < 0;
	const needsManifest = !existingManifest;
	const willRotateVapid = !vault.vapidPublicKey || !vault.vapidPrivateKey;
	const plan = [
		...(needsManifest ? ["initialize remote deployment manifest"] : []),
		...(needsVersionUpdate ? [`deploy Worker API artifact ${targetVersion}`] : []),
		"ensure D1 manifest and migration tables",
		"ensure encrypted browser-session R2 bucket and Worker binding",
		...(willRotateVapid ? ["rotate VAPID push keys and require legacy web push refresh"] : ["preserve VAPID push keys"]),
		"verify /api/capabilities",
		"write deployment manifest",
	];
	console.log(`Sickrat vault update: ${vault.name}`);
	console.log(`Current vault: ${currentVersion}`);
	console.log(`Target vault:  ${targetVersion}`);
	console.log("");
	console.log("Plan:");
	for (const item of plan) console.log(`  - ${item}`);
	if (dryRun) return;
	if (!yes && process.stdin.isTTY) {
		const readline = createInterface({ input: process.stdin, output: process.stderr });
		try {
			const answer = await readline.question("Apply update? [y/N] ");
			if (!/^y(es)?$/i.test(answer.trim())) {
				console.error("Vault update cancelled.");
				return;
			}
		} finally {
			readline.close();
		}
	}
	const lock = await acquireUpdateLock(vault, cloudflare.accessToken, currentVersion, targetVersion, forceUnlock);
	try {
		await ensureManifestTables(vault, cloudflare.accessToken);
		await ensureBrowserSessionTables(vault.accountId, cloudflare.accessToken, vault.d1Id);
		await markUpdateStep(vault, cloudflare.accessToken, "ensure_manifest_tables");
		const r2Name = vault.r2Name ?? getVaultResourceNames(vault.name).r2Name;
		await ensureR2Bucket(vault.accountId, cloudflare.accessToken, r2Name);
		await markUpdateStep(vault, cloudflare.accessToken, "ensure_browser_session_r2");
		const artifact = process.env.SICKRAT_WEB_DIST ? await resolveWebArtifact() : await downloadReleaseWebArtifact(targetVersion, true);
		await markUpdateStep(vault, cloudflare.accessToken, "download_artifact");
		const vapid = await deployVaultWorker({
			accessToken: cloudflare.accessToken,
			accountId: vault.accountId,
			scriptName: vault.scriptName,
			d1Id: vault.d1Id,
			r2Name,
			vaultName: vault.name,
			version: targetVersion,
			artifact,
			vapid: vault.vapidPublicKey && vault.vapidPrivateKey ? { publicKey: vault.vapidPublicKey, privateKey: vault.vapidPrivateKey } : undefined,
		});
		await markUpdateStep(vault, cloudflare.accessToken, "deploy_worker");
		await waitForVaultVersion(vault.workerUrl, targetVersion);
		const manifest = createVaultManifest({
			vault,
			version: targetVersion,
			fromVersion: currentVersion,
			migrationsApplied: Array.from(new Set([...(existingManifest?.migrationsApplied ?? []), "0001_manifest", "0002_browser_sessions", `deploy_${targetVersion}`])),
			lastUpdateStartedAt: lock.startedAt,
		});
		await writeRemoteManifest(vault, cloudflare.accessToken, manifest);
		await markUpdateStep(vault, cloudflare.accessToken, "write_manifest");
		const nextVault = { ...vault, r2Name, vapidPublicKey: vapid.publicKey, vapidPrivateKey: vapid.privateKey };
		const latestConfig = await readConfig();
		const otherVaults = (latestConfig.vaults ?? []).filter((existing) => existing.accountId !== vault.accountId || existing.slug !== vault.slug);
		await writeConfig({ ...latestConfig, workerUrl: vault.workerUrl, vaults: [...otherVaults, nextVault] });
		await releaseUpdateLock(vault, cloudflare.accessToken);
		console.log(`Vault ${vault.name} updated to ${targetVersion}.`);
		if (willRotateVapid) {
			console.log("Push keys were rotated for this legacy vault. Enable native notifications in the iOS app; legacy web push has been retired.");
		}
	} catch (error) {
		console.error("Vault update failed. The update lock remains for inspection or --force-unlock retry.");
		throw error;
	}
}

async function updateAll(args: string[]) {
	await selfUpdate(args);
	await vaultUpdate(["vault", "update", ...args.slice(1)]);
}

async function pair(args: string[]) {
	const workerUrlArg = args[1];
	if (!workerUrlArg) usage(1);
	const workerUrl = normalizeWorkerUrl(workerUrlArg);
	const label = getArgValue(args, "--label") ?? hostname();
	const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
	const publicKey = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
	const privateKey = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
	const pairing = await api<PairingCodeResponse>(workerUrl, "/api/devices/pairing-codes", {
		method: "POST",
		body: JSON.stringify({ label, publicKey }),
	});

	console.error(`Pairing code: ${pairing.code}`);
	console.error(`Expires: ${new Date(pairing.expiresAt).toLocaleString()}`);
	console.error(`A pairing notification was sent if push is enabled. Otherwise open ${workerUrl}/devices and enter the code.`);
	console.error("Waiting for approval...");

	let lastHeartbeatAt = 0;
	while (true) {
		await new Promise((resolve) => setTimeout(resolve, 2000));
		const status = await api<PairingCodeStatusResponse>(
			workerUrl,
			`/api/devices/pairing-codes/${pairing.code}/status`,
		);
		if (status.status === "expired") throw new Error("Pairing code expired.");
		if (status.status === "approved") {
			const config = await readConfig();
			await writeConfig({
				...config,
				workerUrl,
				deviceId: status.deviceId,
				label,
				signingPrivateKey: privateKey,
				signingPublicKey: publicKey,
				pairedAt: new Date().toISOString(),
			});
			console.error(`Paired ${label}.`);
			return;
		}
		const now = Date.now();
		if (now - lastHeartbeatAt > 10_000) {
			const remainingMs = Math.max(0, Date.parse(pairing.expiresAt) - now);
			const remainingSeconds = Math.ceil(remainingMs / 1000);
			console.error(`Still waiting for phone approval. Pairing expires in ${remainingSeconds}s.`);
			lastHeartbeatAt = now;
		}
	}
}

async function signRequest(config: Config, input: Omit<ApprovalRequestCreate, "signature">) {
	if (!config.signingPrivateKey) throw new Error("No device signing key found. Run sickrat pair <worker-url> first.");
	const key = await crypto.subtle.importKey(
		"jwk",
		config.signingPrivateKey,
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		{ name: "ECDSA", hash: "SHA-256" },
		key,
		textEncoder.encode(canonicalApprovalPayload(input)),
	);
	return bytesToBase64Url(normalizeEcdsaSignature(signature));
}

async function decryptGrant(grant: EncryptedGrant, privateKey: CryptoKey) {
	if (grant.alg !== "ECDH-P256-HKDF-SHA256-AES-256-GCM:v1") {
		throw new Error(`Unsupported grant algorithm: ${grant.alg}`);
	}
	const publicKey = await crypto.subtle.importKey(
		"jwk",
		grant.ephemeralPublicKey,
		{ name: "ECDH", namedCurve: "P-256" },
		false,
		[],
	);
	const sharedSecret = await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256);
	const hkdfKey = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveKey"]);
	const aesKey = await crypto.subtle.deriveKey(
		{ name: "HKDF", hash: "SHA-256", salt: grantWrapSalt, info: grantWrapInfo },
		hkdfKey,
		{ name: "AES-GCM", length: 256 },
		false,
		["decrypt"],
	);
	const plaintext = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: base64UrlToBytes(grant.iv) },
		aesKey,
		base64UrlToBytes(grant.ciphertext),
	);
	return JSON.parse(textDecoder.decode(plaintext)) as GrantPayload;
}

function validateRequestMessage(message: string | undefined) {
	if (message !== undefined && (!message.trim() || message.trim() !== message || message.length > 600)) {
		throw new Error("Request message must be non-empty, 600 characters or fewer, and have no leading or trailing spaces.");
	}
}

function uniqueRefs(refs: string[], allowEmpty = false) {
	const unique: string[] = [];
	const seen = new Set<string>();
	for (const ref of refs) {
		if (!ref.trim() || ref.trim() !== ref) throw new Error(`Invalid Sickrat reference: ${ref}`);
		if (seen.has(ref)) continue;
		seen.add(ref);
		unique.push(ref);
	}
	if (!allowEmpty && unique.length === 0) throw new Error("At least one Sickrat reference is required.");
	return unique;
}

async function requestGrant(input: { refs: string[]; resourceRequests?: ApprovalRequestCreate["resourceRequests"]; message?: string; command: string; accessDurationSeconds?: number; approvalWaitSeconds?: number; allowCache?: boolean; signal?: AbortSignal; onCreated?: (requestId: string, approvalUrl: string) => void }) {
	input.signal?.throwIfAborted();
	validateRequestMessage(input.message);
	const hasNonSecretRequests = input.resourceRequests?.some((request) => request.type !== "secret") ?? false;
	const refs = uniqueRefs(input.refs, hasNonSecretRequests);
	const approvalWaitSeconds = input.approvalWaitSeconds ?? 2 * 60;
	const config = await readConfig();
	if (!config.workerUrl || !config.deviceId) {
		throw new Error("No paired device config found. Run sickrat pair <worker-url> first.");
	}
	const generating = input.resourceRequests?.some(r => r.type === "secret" && r.generate !== undefined) ?? false;
  if (generating) {
    const capabilities = await api<{passwordGeneration?: {version?: number}}>(config.workerUrl, "/api/capabilities");
    if (capabilities.passwordGeneration?.version !== 1) throw new Error("This vault needs a backend update before it can accept password-generation requests.");
  }
  if (input.allowCache !== false && !generating) {
		const cached = await findCachedGrant({ workerUrl: config.workerUrl, deviceId: config.deviceId, refs, resourceRequests: input.resourceRequests, config });
		if (cached) {
			console.error(`Using timed local grant approved until ${cached.entry.expiresAt}.`);
			return cached.grant;
		}
	}
	const keyPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
	const ephemeralPublicKey = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
	const unsigned = {
		deviceId: config.deviceId,
		command: input.command,
		message: input.message,
		secretRefs: refs,
		resourceRequests: hasNonSecretRequests ? input.resourceRequests : undefined,
		accessDurationSeconds: input.accessDurationSeconds,
		approvalWaitSeconds,
		ephemeralPublicKey,
		timestamp: new Date().toISOString(),
		nonce: bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16))),
	};
	const signature = await signRequest(config, unsigned);
	const created = await api<{ requestId: string; status: "pending" }>(config.workerUrl, "/api/approval-requests", {
		method: "POST",
		body: JSON.stringify({ ...unsigned, signature }),
		signal: input.signal,
	});
	input.onCreated?.(created.requestId, `${config.workerUrl}/approve/${encodeURIComponent(created.requestId)}`);
	console.error(
		input.accessDurationSeconds
			? `Timed access request ${created.requestId} sent for ${formatDuration(input.accessDurationSeconds)}. Waiting for phone approval...`
			: `Approval request ${created.requestId} sent. Waiting for phone approval...`,
	);
	if (approvalWaitSeconds !== 2 * 60) {
		console.error(`CLI will wait up to ${formatDuration(approvalWaitSeconds)} for approval.`);
	}
	const oauthLabels = (input.resourceRequests ?? [])
		.filter((request) => request.type === "oauth_token")
		.map((request) => request.type === "oauth_token" ? `${request.providerId}${request.connectionName ? `/${request.connectionName}` : ""} (${request.scopes.join(", ")})` : "");
	const browserSessionLabels = (input.resourceRequests ?? [])
		.filter((request) => request.type === "browser_session")
		.map((request) => request.type === "browser_session" ? `sickrat://${request.resourceRef} (${request.access.replaceAll("_", " ")})` : "");
	console.error(`Requested resources: ${[...refs, ...oauthLabels, ...browserSessionLabels].join(", ")}`);
	console.error(`If the notification does not appear, open ${config.workerUrl}/approve/${encodeURIComponent(created.requestId)} on your phone.`);

	const started = Date.now();
	let lastHeartbeatAt = 0;
	const approvalWaitMs = approvalWaitSeconds * 1000;
	while (Date.now() - started < approvalWaitMs) {
		input.signal?.throwIfAborted();
		await new Promise((resolve) => setTimeout(resolve, 1500));
		input.signal?.throwIfAborted();
		const result = await api<{
			status: "pending" | "approved" | "denied";
			grantCiphertext: EncryptedGrant | null;
			accessExpiresAt?: string | null;
		}>(config.workerUrl, `/api/approvals/${created.requestId}/grant`, { signal: input.signal });
		if (result.status === "denied") throw new Error("Request denied.");
		if (result.status === "approved" && result.grantCiphertext) {
			const grant = await decryptGrant(result.grantCiphertext, keyPair.privateKey);
      for (const resource of input.resourceRequests ?? []) {
        if (resource.type === "secret" && resource.generate && !passwordMeetsConstraints(grant.secrets?.[resource.ref] ?? "", resource.generate)) throw new Error("Approved password does not meet requested constraints.");
      }
			const secrets = grant.secrets ?? {};
			for (const ref of refs) {
				if (secrets[ref] === undefined) throw new Error(`Approved grant did not include ${ref}.`);
			}
			for (const request of input.resourceRequests ?? []) {
				if (request.type === "oauth_token") {
					if (!request.env) throw new Error(`OAuth request for ${request.providerId} did not include an environment binding.`);
					const token = grant.oauthTokens?.[request.env];
					if (!token) throw new Error(`Approved grant did not include OAuth token ${request.env}.`);
					if (token.providerId !== request.providerId) throw new Error(`OAuth grant provider mismatch for ${request.env}.`);
					if (request.connectionName && token.connectionName !== request.connectionName) throw new Error(`OAuth grant connection mismatch for ${request.env}.`);
					if (request.scopes.some((scope) => !token.scopes.includes(scope))) throw new Error(`OAuth grant scopes do not cover ${request.env}.`);
					if (token.expiresAt && Date.parse(token.expiresAt) <= Date.now()) throw new Error(`OAuth grant for ${request.env} is already expired.`);
				}
				if (request.type === "browser_session") {
					const session = grant.browserSession;
					if (!session || session.resourceRef !== request.resourceRef || session.access !== request.access) {
						throw new Error("Approved grant did not include the requested browser-session transaction.");
					}
					if (Date.parse(session.expiresAt) <= Date.now()) throw new Error("Browser-session transaction grant is already expired.");
				}
			}
			if (input.allowCache !== false && !generating && grant.accessExpiresAt && Date.parse(grant.accessExpiresAt) > Date.now()) {
				const providerExpiries = Object.values(grant.oauthTokens ?? {})
					.map((token) => token.expiresAt ? Date.parse(token.expiresAt) : Number.POSITIVE_INFINITY)
					.filter(Number.isFinite);
				const cacheExpiresAt = new Date(Math.min(Date.parse(grant.accessExpiresAt), ...providerExpiries)).toISOString();
				const cacheKey = await deriveGrantCacheKey(config);
				const encrypted = await encryptCachedGrant(grant, cacheKey);
				await saveCachedGrant({
					workerUrl: config.workerUrl,
					deviceId: config.deviceId,
					resourceKeys: cacheResourceKeys(refs, input.resourceRequests),
					...encrypted,
					approvedAt: grant.approvedAt,
					expiresAt: cacheExpiresAt,
					command: input.command,
					message: input.message,
				});
				console.error(`Approved. Timed local grant cached until ${cacheExpiresAt}.`);
				return grant;
			}
			console.error("Approved. Grant received.");
			return grant;
		}
		const now = Date.now();
		if (now - lastHeartbeatAt > 10_000) {
			const remainingSeconds = Math.max(0, Math.ceil((approvalWaitMs - (now - started)) / 1000));
			console.error(
				`Still waiting for phone approval. CLI wait ends in ${remainingSeconds}s. Fallback: ${config.workerUrl}/approve/${encodeURIComponent(created.requestId)}`,
			);
			lastHeartbeatAt = now;
		}
	}

	throw new Error("Timed out waiting for approval.");
}

async function revealSecret(args: string[]) {
	const ref = args.find((arg, index) => index > 0 && !arg.startsWith("-") && args[index - 1] !== "--message" && args[index - 1] !== "-m" && args[index - 1] !== "--approval-timeout");
	if (!ref?.trim() || ref.trim() !== ref) commandHelp("reveal");
	const message = getAnyArgValue(args, ["--message", "-m"]) ?? undefined;
	const approvalWaitSeconds = parseApprovalTimeout(getAnyArgValue(args, ["--approval-timeout"]) ?? undefined);
	for (let index = 1; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--message" || arg === "-m" || arg === "--approval-timeout") {
			index += 1;
			continue;
		}
		if (arg !== ref) throw new Error(`Unknown sickrat reveal option: ${arg}`);
	}
	const grant = await requestGrant({
		refs: [ref],
		message,
		approvalWaitSeconds,
		command: `sickrat reveal ${ref}`,
		allowCache: false,
	});
	process.stdout.write(grant.secrets?.[ref] ?? "");
}

function parseEnvAssignment(value: string) {
	const match = value.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
	if (!match) throw new Error(`Expected KEY=value, got: ${value}`);
	return { key: match[1], value: match[2] };
}

function unquoteDotenvValue(value: string) {
	const trimmed = value.trim();
	if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1);
	if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
		return trimmed
			.slice(1, -1)
			.replace(/\\n/g, "\n")
			.replace(/\\r/g, "\r")
			.replace(/\\t/g, "\t")
			.replace(/\\"/g, '"')
			.replace(/\\\\/g, "\\");
	}
	const commentIndex = trimmed.search(/\s#/);
	return (commentIndex >= 0 ? trimmed.slice(0, commentIndex) : trimmed).trim();
}

function parseDotenv(content: string, path: string) {
	const values: Record<string, string> = {};
	const lines = content.split(/\r?\n/);
	for (let index = 0; index < lines.length; index += 1) {
		const raw = lines[index];
		const trimmed = raw.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const withoutExport = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trimStart() : trimmed;
		const equalIndex = withoutExport.indexOf("=");
		if (equalIndex <= 0) throw new Error(`${path}:${index + 1}: expected KEY=value`);
		const key = withoutExport.slice(0, equalIndex).trim();
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`${path}:${index + 1}: invalid env key ${key}`);
		values[key] = unquoteDotenvValue(withoutExport.slice(equalIndex + 1));
	}
	return values;
}

function formatCommand(commandArgs: string[]) {
	return commandArgs
		.map((arg) => (/^[A-Za-z0-9_./:=@+-]+$/.test(arg) ? arg : JSON.stringify(arg)))
		.join(" ");
}

async function runWithSecrets(args: string[]) {
	const separatorIndex = args.indexOf("--");
	if (separatorIndex < 0 || separatorIndex === args.length - 1) commandHelp("run");
	const beforeCommand = args.slice(1, separatorIndex);
	const commandArgs = args.slice(separatorIndex + 1);
	const directEnv = getAllArgValues(beforeCommand, "--env").map(parseEnvAssignment);
	const envFiles = getAllArgValues(beforeCommand, "--env-file");
  const generated = generationPolicies(getAllArgValues(beforeCommand, "--generate-env"), getAllArgValues(beforeCommand, "--password-constraints"));
	const message = getAnyArgValue(beforeCommand, ["--message", "-m"]) ?? undefined;
	const accessDurationSeconds = parseAccessDuration(getAnyArgValue(beforeCommand, ["--access-for"]) ?? undefined);
	const approvalWaitSeconds = parseApprovalTimeout(getAnyArgValue(beforeCommand, ["--approval-timeout"]) ?? undefined);
	validateRequestMessage(message);

	for (let index = 0; index < beforeCommand.length; index += 1) {
		const arg = beforeCommand[index];
		if (arg === "--generate-env" || arg === "--password-constraints" || arg === "--env" || arg === "--env-file" || arg === "--message" || arg === "-m" || arg === "--access-for" || arg === "--approval-timeout") {
			index += 1;
			continue;
		}
		throw new Error(`Unknown sickrat run option: ${arg}`);
	}

	const env: NodeJS.ProcessEnv = { ...process.env };
	const refByKey = new Map<string, string>();
	const oauthByKey = new Map<string, Extract<ParsedEnvResource, { type: "oauth_token" }>>();
	const preservedEnvFileKeys = new Set<string>();
	for (const envFile of envFiles) {
		const parsed = parseDotenv(await readFile(envFile, "utf8"), envFile);
		for (const [key, value] of Object.entries(parsed)) {
			const resource = parseSickratUri(value);
			if (resource?.type === "secret") {
				refByKey.set(key, resource.ref);
				oauthByKey.delete(key);
				preservedEnvFileKeys.delete(key);
			} else if (resource?.type === "oauth_token") {
				oauthByKey.set(key, resource);
				refByKey.delete(key);
				preservedEnvFileKeys.delete(key);
			} else {
				refByKey.delete(key);
				oauthByKey.delete(key);
				env[key] = value;
				preservedEnvFileKeys.add(key);
			}
		}
	}
	for (const { key, value } of directEnv) {
		const resource = parseSickratUri(value);
		if (resource?.type === "oauth_token") {
			oauthByKey.set(key, resource);
			refByKey.delete(key);
		} else {
			refByKey.set(key, resource?.type === "secret" ? resource.ref : value);
			oauthByKey.delete(key);
		}
		preservedEnvFileKeys.delete(key);
	}
  for (const resource of generated) {
    if (refByKey.has(resource.env) || oauthByKey.has(resource.env) || preservedEnvFileKeys.has(resource.env) || [...refByKey.values()].includes(resource.ref) || generated.filter(r => r.ref === resource.ref).length > 1) throw new Error("Generated password bindings must use distinct keys and new refs, without other bindings for that ref.");
    refByKey.set(resource.env, resource.ref);
  }
	if (refByKey.size === 0 && oauthByKey.size === 0) throw new Error("No Sickrat resource references found. Use --env KEY=ref or sickrat:// refs in --env-file.");

	const refs = uniqueRefs([...refByKey.values()], oauthByKey.size > 0);
	const grant = await requestGrant({
		refs,
		resourceRequests: [
			...[...refByKey].map(([key, ref]) => generated.find(r => r.env === key) ?? resourceRequestForEnv({ type: "secret", ref }, key)),
			...[...oauthByKey].map(([key, resource]) => resourceRequestForEnv(resource, key)),
		],
		message,
		accessDurationSeconds,
		approvalWaitSeconds,
		command: `sickrat run -- ${formatCommand(commandArgs)}`,
	});
	for (const [key, ref] of refByKey) {
		const value = grant.secrets?.[ref];
		if (value === undefined) throw new Error(`Approved grant did not include ${ref}.`);
		env[key] = value;
	}
	for (const [key] of oauthByKey) {
		const token = grant.oauthTokens?.[key];
		if (!token) throw new Error(`Approved grant did not include OAuth token ${key}.`);
		env[key] = token.accessToken;
	}

	console.error(`Starting child process with ${refByKey.size + oauthByKey.size} Sickrat env values and ${preservedEnvFileKeys.size} preserved env-file values.`);
	const code = await runChild(commandArgs[0], commandArgs.slice(1), env);
	process.exit(code);
}

function browserSessionAssociatedData(grant: BrowserSessionGrant) {
	return textEncoder.encode(JSON.stringify([
		"sickrat-browser-session",
		grant.vaultId,
		grant.sessionId,
		grant.resourceRef,
		grant.artifactObjectKey,
		"browser_session",
	]));
}

async function importBrowserSessionDataKey(dataKey: string) {
	const bytes = base64UrlToBytes(dataKey);
	if (bytes.byteLength !== 32) throw new Error("Approved browser-session data key is malformed.");
	try {
		return await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
	} finally {
		bytes.fill(0);
	}
}

async function encryptBrowserSessionArtifact(bundle: BrowserSessionBundle, key: CryptoKey, grant: BrowserSessionGrant) {
	assertBrowserSessionBundle(bundle);
	const plaintext = Buffer.from(JSON.stringify(bundle), "utf8");
	const iv = crypto.getRandomValues(new Uint8Array(12));
	try {
		const ciphertext = await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv, additionalData: browserSessionAssociatedData(grant) },
			key,
			plaintext,
		);
		return Buffer.from(JSON.stringify({
			alg: "AES-256-GCM",
			iv: bytesToBase64Url(iv),
			ciphertext: bytesToBase64Url(new Uint8Array(ciphertext)),
		}), "utf8");
	} finally {
		plaintext.fill(0);
		iv.fill(0);
	}
}

async function decryptBrowserSessionArtifact(encrypted: ArrayBuffer, key: CryptoKey, grant: BrowserSessionGrant) {
	if (encrypted.byteLength === 0 || encrypted.byteLength > 32 * 1024 * 1024 + 64 * 1024) {
		throw new Error("Encrypted browser-session artifact is empty or exceeds the size limit.");
	}
	let envelope: Record<string, unknown>;
	try {
		envelope = JSON.parse(textDecoder.decode(encrypted)) as Record<string, unknown>;
	} catch {
		throw new Error("Encrypted browser-session artifact envelope is malformed.");
	}
	if (
		!envelope ||
		typeof envelope !== "object" ||
		Array.isArray(envelope) ||
		Object.keys(envelope).some((keyName) => !["alg", "iv", "ciphertext"].includes(keyName)) ||
		envelope.alg !== "AES-256-GCM" ||
		typeof envelope.iv !== "string" ||
		typeof envelope.ciphertext !== "string"
	) {
		throw new Error("Encrypted browser-session artifact envelope is unsupported.");
	}
	const iv = base64UrlToBytes(envelope.iv);
	const ciphertext = base64UrlToBytes(envelope.ciphertext);
	if (iv.byteLength !== 12) throw new Error("Encrypted browser-session artifact IV is malformed.");
	try {
		const plaintext = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv, additionalData: browserSessionAssociatedData(grant) },
			key,
			ciphertext,
		);
		const bytes = new Uint8Array(plaintext);
		try {
			const bundle = JSON.parse(textDecoder.decode(bytes)) as unknown;
			assertBrowserSessionBundle(bundle);
			return bundle;
		} finally {
			bytes.fill(0);
		}
	} catch (error) {
		if (error instanceof Error && error.message === "Invalid browser-session bundle structure.") throw error;
		throw new Error("Browser-session artifact could not be authenticated or decrypted.");
	} finally {
		iv.fill(0);
		ciphertext.fill(0);
	}
}

async function browserSessionArtifactRequest(
	workerUrl: string,
	grant: BrowserSessionGrant,
	method: "GET" | "PUT" | "POST",
	pathSuffix = "artifact",
	body?: BodyInit,
) {
	const response = await fetch(
		`${workerUrl}/api/browser-sessions/${encodeURIComponent(grant.sessionId)}/${pathSuffix}`,
		{
			method,
			headers: {
				authorization: `SickratBrowserSession ${grant.transactionCapability}`,
				...(body ? { "content-type": pathSuffix === "artifact" ? "application/octet-stream" : "application/json" } : {}),
			},
			body,
		},
	);
	if (!response.ok) {
		const payload = (await response.json().catch(() => null)) as { error?: string } | null;
		throw new Error(payload?.error ?? `Browser-session transaction failed with HTTP ${response.status}.`);
	}
	return response;
}

async function abortBrowserSessionTransaction(workerUrl: string, grant: BrowserSessionGrant, safeReasonCode: string) {
	await browserSessionArtifactRequest(
		workerUrl,
		grant,
		"POST",
		"abort",
		JSON.stringify({ safeReasonCode }),
	);
}

async function runBrowserSessionChild(
	input: BrowserSessionInput,
	commandArgs: string[],
	timeoutMs: number,
) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error("Browser-session child transaction timed out.")), timeoutMs);
	const safeEnvironment = { ...process.env };
	delete safeEnvironment.SICKRAT_BROWSER_SESSION_INPUT_FD;
	delete safeEnvironment.SICKRAT_BROWSER_SESSION_OUTPUT_FD;
	safeEnvironment.SICKRAT_BROWSER_SESSION_INPUT_FD = "3";
	safeEnvironment.SICKRAT_BROWSER_SESSION_OUTPUT_FD = "4";
	const child = spawn(commandArgs[0], commandArgs.slice(1), {
		env: safeEnvironment,
		stdio: ["inherit", "inherit", "inherit", "pipe", "pipe"],
	});
	const inputChannel = child.stdio[3] as Writable;
	const outputChannel = child.stdio[4] as Readable;
	let forceKillTimer: NodeJS.Timeout | undefined;
	const exit = new Promise<number>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (forceKillTimer) clearTimeout(forceKillTimer);
			if (signal) reject(new Error(`Approved browser-session child exited with signal ${signal}.`));
			else resolve(code ?? 1);
		});
	});
	const stopChild = () => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		child.kill("SIGTERM");
		if (!forceKillTimer) {
			forceKillTimer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			}, 2_000);
			forceKillTimer.unref();
		}
	};
	const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
	for (const signal of signals) process.once(signal, stopChild);
	controller.signal.addEventListener("abort", stopChild, { once: true });

	try {
		await writeLengthPrefixedJson(inputChannel, input, { timeoutMs, signal: controller.signal });
		const [result, exitCode] = await Promise.all([
			readLengthPrefixedJson(outputChannel, { timeoutMs, signal: controller.signal }),
			exit,
		]);
		if (exitCode !== 0) throw new Error(`Approved browser-session child exited with code ${exitCode}.`);
		if (!isBrowserSessionResult(result)) throw new Error("Approved browser-session child returned an invalid result.");
		return result;
	} finally {
		clearTimeout(timer);
		if (forceKillTimer) clearTimeout(forceKillTimer);
		controller.abort();
		inputChannel.destroy();
		outputChannel.destroy();
		for (const signal of signals) process.off(signal, stopChild);
	}
}

async function browserSessionCommand(args: string[]) {
	const action = args[1];
	if (!["create", "run", "replace"].includes(action ?? "")) {
		throw new Error("Browser-session action must be create, run, or replace.");
	}
	const referenceValue = args[2];
	if (!referenceValue || referenceValue.startsWith("-")) throw new Error("A browser-session reference is required.");
	const delimiter = args.indexOf("--");
	if (delimiter < 0 || delimiter === args.length - 1) throw new Error("A userland command is required after --.");
	const options = args.slice(3, delimiter);
	const commandArgs = args.slice(delimiter + 1);
	const message = getAnyArgValue(options, ["--message", "-m"]) ?? undefined;
	const approvalWaitSeconds = parseApprovalTimeout(getArgValue(options, "--approval-timeout") ?? undefined);
	const transactionTimeoutSeconds = parseDuration(getArgValue(options, "--transaction-timeout") ?? "10m", "Transaction timeout");
	if (!transactionTimeoutSeconds || transactionTimeoutSeconds < 60 || transactionTimeoutSeconds > 60 * 60) {
		throw new Error("Transaction timeout must be between 1 minute and 1 hour.");
	}
	const readOnly = options.includes("--read-only");
	for (let index = 0; index < options.length; index += 1) {
		const option = options[index];
		if (["--message", "-m", "--approval-timeout", "--transaction-timeout"].includes(option)) {
			index += 1;
			continue;
		}
		if (option === "--read-only") continue;
		throw new Error(`Unknown sickrat browser-session option: ${option}`);
	}
	if (readOnly && action !== "run") throw new Error("--read-only is supported only by browser-session run.");
	validateRequestMessage(message);
	const reference = parseBrowserSessionReference(referenceValue);
	const access: BrowserSessionAccess = action === "create"
		? "create"
		: action === "replace"
			? "replace"
			: readOnly
				? "restore"
				: "restore_and_update";
	const resourceRequest = { type: "browser_session" as const, resourceRef: reference.resourceRef, access };
	const grantPayload = await requestGrant({
		refs: [],
		resourceRequests: [resourceRequest],
		message,
		command: `sickrat browser-session ${action} ${reference.uri} -- ${formatCommand(commandArgs)}`,
		approvalWaitSeconds,
		allowCache: false,
	});
	const grant = grantPayload.browserSession;
	if (!grant || grant.resourceRef !== reference.resourceRef || grant.access !== access) {
		throw new Error("Approved grant did not contain the requested browser-session transaction.");
	}
	if (Date.parse(grant.expiresAt) <= Date.now()) throw new Error("Approved browser-session transaction has expired.");
	const config = await readConfig();
	if (!config.workerUrl) throw new Error("No paired Sickrat vault is configured.");
	const dataKey = await importBrowserSessionDataKey(grant.dataKey);
	grant.dataKey = "";

	let bundle: BrowserSessionBundle | undefined;
	try {
		if (access === "restore" || access === "restore_and_update") {
			const response = await browserSessionArtifactRequest(config.workerUrl, grant, "GET");
			bundle = await decryptBrowserSessionArtifact(await response.arrayBuffer(), dataKey, grant);
		}
		const childInput: BrowserSessionInput = {
			resourceRef: reference.resourceRef,
			access,
			...(bundle ? { bundle } : {}),
		};
		console.error(`Starting approved userland browser-session ${action} transaction.`);
		const result = await runBrowserSessionChild(childInput, commandArgs, transactionTimeoutSeconds * 1000);
		bundle = undefined;
		if (result.action === "abort") {
			await abortBrowserSessionTransaction(config.workerUrl, grant, result.safeReasonCode);
			console.error(`Browser-session transaction aborted safely: ${result.safeReasonCode}.`);
			if (result.safeReasonCode !== "unchanged" && result.safeReasonCode !== "user_cancelled") {
				throw new Error(`Browser-session transaction did not commit: ${result.safeReasonCode}.`);
			}
			return;
		}
		if (access === "restore") {
			await abortBrowserSessionTransaction(config.workerUrl, grant, "operation_failed").catch(() => undefined);
			throw new Error("A read-only browser-session child must abort with unchanged instead of committing.");
		}
		const encrypted = await encryptBrowserSessionArtifact(result.bundle, dataKey, grant);
		try {
			await browserSessionArtifactRequest(config.workerUrl, grant, "PUT", "artifact", encrypted);
		} finally {
			encrypted.fill(0);
		}
		console.error(`Browser-session ${action} transaction committed.`);
	} catch (error) {
		bundle = undefined;
		await abortBrowserSessionTransaction(config.workerUrl, grant, "operation_failed").catch(() => undefined);
		throw error;
	} finally {
		grant.transactionCapability = "";
	}
}

async function notificationsCommand(args: string[]) {
  const action = args[1];
  const config = await readConfig();
  if (!config.workerUrl) throw new Error("No paired Sickrat vault is configured.");
  const setupPath = getArgValue(args, "--setup-file");
  if (!setupPath) throw new Error("Provide --setup-file with your private notification setup file.");
  const setup = JSON.parse(await readFile(resolve(setupPath), "utf8")) as {type?:string;version?:number;origin?:string;secret?:string};
  if (setup.type !== "sickrat-native-push-setup" || setup.version !== 1 || setup.origin !== config.workerUrl.replace(/\/$/, "") || !setup.secret || !/^[A-Za-z0-9_-]{43}$/.test(setup.secret)) throw new Error("Notification setup file does not match this vault.");
  const headers = {authorization: `Bearer ${setup.secret}`};
  if (action === "approve" && args[2]) {
    await api(config.workerUrl, "/api/native-push/enroll/approve", {method:"POST", headers, body:JSON.stringify({code:args[2].toUpperCase()})});
    console.log("Notification enrollment approved for this device.");
    return;
  }
  if (action === "list") {
    const result = await api<{devices: Array<{id:string;createdAt:string;updatedAt:string}>}>(config.workerUrl, "/api/native-push/devices", {headers});
    if (args.includes("--json")) console.log(JSON.stringify(result.devices, null, 2));
    else if (!result.devices.length) console.log("No iPhone notification devices.");
    else for (const device of result.devices) console.log(`${device.id}\t${device.createdAt}\t${device.updatedAt}`);
    return;
  }
  if (action === "remove" && args[2] && args.includes("--yes")) {
    await api(config.workerUrl, `/api/native-push/devices/${encodeURIComponent(args[2])}/revoke`, {method:"POST", headers});
    console.log("iPhone notification device removed.");
    return;
  }
  throw new Error("Usage: sickrat notifications list --setup-file <path> [--json] | sickrat notifications remove <id> --setup-file <path> --yes");
}

async function main() {
	const args = process.argv.slice(2);
	const command = args[0];
	try {
		if (!command || command === "--help" || command === "-h") usage(0);
		if (command === "--version" || command === "-v" || command === "version") {
			console.log(cliVersion);
			return;
		}
		if (hasHelpFlag(args)) {
			if (command === "mcp") commandHelp("mcp");
			if (command === "login") commandHelp("login");
			if (command === "vault" && args[1] === "create") commandHelp("vault create");
			if (command === "vault" && args[1] === "status") commandHelp("vault status");
			if (command === "vault" && args[1] === "update") commandHelp("vault update");
			if (command === "provider") commandHelp("provider");
			if (command === "connection") commandHelp("connection");
			if (command === "self" && args[1] === "update") commandHelp("self update");
			if (command === "update") commandHelp("update");
			if (command === "pair") commandHelp("pair");
			if (command === "run") commandHelp("run");
			if (command === "browser-session") commandHelp("browser-session");
			if (command === "reveal" || command === "request") commandHelp("reveal");
			unknownCommand(command);
		}
		if (command === "mcp") return await startMcp(args.slice(1), {
			status: async () => {
				const config = await readConfig();
				if (!config.workerUrl || !config.deviceId || !config.signingPrivateKey) throw new Error("Run sickrat pair <worker-url> first.");
				return { workerUrl: config.workerUrl, deviceId: config.deviceId, label: config.label, pairedAt: config.pairedAt };
			},
			providers: listOAuthProviders,
			connections: () => listOAuthConnections(false),
			request: requestGrant,
		}, cliVersion);
		if (command === "login") return await cloudflareLogin(args);
		if (command === "provision") return await createVault(args);
		if (command === "vault" && args[1] === "create") return await createVault(args.slice(1));
		if (command === "vault" && args[1] === "status") return await vaultStatus(args);
		if (command === "vault" && args[1] === "update") return await vaultUpdate(args);
		if (command === "self" && args[1] === "update") return await selfUpdate(args);
		if (command === "update") return await updateAll(args);
		if (command === "pair") return await pair(args);
		if (command === "notifications") return await notificationsCommand(args);
		if (command === "provider") return await providerCommand(args);
		if (command === "connection") return await connectionCommand(args);
		if (command === "run") return await runWithSecrets(args);
		if (command === "browser-session") return await browserSessionCommand(args);
		if (command === "reveal") return await revealSecret(args);
		if (command === "request") {
			console.error("sickrat request is deprecated. Use sickrat reveal for explicit stdout reveal, or sickrat run for env injection.");
			return await revealSecret(["reveal", ...args.slice(1)]);
		}
		unknownCommand(command);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}

void main();
