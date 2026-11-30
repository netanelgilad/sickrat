export const oauthReferenceSegmentPattern = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export function isOAuthReferenceSegment(value: string) {
	return oauthReferenceSegmentPattern.test(value);
}

export type OAuthScopeRisk = "low" | "medium" | "high" | "sensitive";

export type OAuthScopeDefinition = {
	id: string;
	label: string;
	description: string;
	risk: OAuthScopeRisk;
};

export type OAuthProvider = {
	id: string;
	name: string;
	description: string;
	authorizationEndpoint: string;
	documentationUrl: string;
	identityScopes: string[];
	connectionScopes: string[];
	scopes: OAuthScopeDefinition[];
	supportsPkce: boolean;
	supportsRefreshToken: boolean;
	clientId: string | null;
	configured: boolean;
	redirectUri: string;
};

export type PairingCodeRequest = {
	label: string;
	publicKey: JsonWebKey;
};

export type PairingCodeResponse = {
	code: string;
	deviceId: string;
	expiresAt: string;
};

export type PairingCodeStatusResponse = {
	status: "pending" | "approved" | "expired";
	deviceId: string;
	workerUrl: string;
};

export type ApprovalResourceRequest =
	| { type: "secret"; ref: string; env?: string; generate?: PasswordConstraints }
	| { type: "oauth_token"; providerId: string; connectionName?: string; scopes: string[]; env?: string }
	| {
			type: "browser_session";
			resourceRef: string;
			access: "create" | "restore" | "restore_and_update" | "replace";
		};

export type OAuthTokenGrant = {
	providerId: string;
	connectionId: string;
	connectionName?: string;
	accessToken: string;
	tokenType: string;
	scopes: string[];
	expiresAt?: string;
};

export type BrowserSessionGrant = {
	sessionId: string;
	resourceRef: string;
	access: "create" | "restore" | "restore_and_update" | "replace";
	vaultId: string;
	artifactObjectKey: string;
	baseEtag?: string;
	dataKey: string;
	transactionCapability: string;
	expiresAt: string;
};

export type ApprovalRequestCreate = {
	deviceId: string;
	command: string;
	message?: string;
	secretRefs: string[];
	resourceRequests?: ApprovalResourceRequest[];
	accessDurationSeconds?: number;
	approvalWaitSeconds?: number;
	ephemeralPublicKey: JsonWebKey;
	timestamp: string;
	nonce: string;
	signature: string;
};

export type GrantPayload = {
	secrets?: Record<string, string>;
	oauthTokens?: Record<string, OAuthTokenGrant>;
	browserSession?: BrowserSessionGrant;
	approvedAt: string;
	accessExpiresAt?: string;
};

export type EncryptedGrant = {
	ephemeralPublicKey: JsonWebKey;
	iv: string;
	ciphertext: string;
	alg: "ECDH-P256-HKDF-SHA256-AES-256-GCM:v1";
};

export function canonicalApprovalPayload(input: Omit<ApprovalRequestCreate, "signature">) {
	return JSON.stringify({
		deviceId: input.deviceId,
		command: input.command,
		message: input.message,
		secretRefs: input.secretRefs,
		resourceRequests: input.resourceRequests,
		accessDurationSeconds: input.accessDurationSeconds,
		approvalWaitSeconds: input.approvalWaitSeconds,
		ephemeralPublicKey: input.ephemeralPublicKey,
		timestamp: input.timestamp,
		nonce: input.nonce,
	});
}

export type PasswordConstraints = {
  length?: number;
  uppercase?: boolean;
  lowercase?: boolean;
  numbers?: boolean;
  symbols?: boolean;
  ambiguous?: boolean;
  symbolCharacters?: string;
  excludeCharacters?: string;
};
export const defaultPasswordConstraints = {
  length: 22, uppercase: true, lowercase: true, numbers: true,
  symbols: false, ambiguous: false, symbolCharacters: "!@#$%^&*()-_=+[]{}:,.?", excludeCharacters: "",
} satisfies Required<PasswordConstraints>;

// Wire rules shared by agent CLI, MCP and Worker; iOS has parity fixtures.
export function passwordConstraints(value: unknown): Required<PasswordConstraints> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Password constraints must be an object.");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !(key in defaultPasswordConstraints) || !Object.hasOwn(defaultPasswordConstraints, key))) throw new Error("Unsupported password constraint.");
  const policy = { ...defaultPasswordConstraints, ...input } as Required<PasswordConstraints>;
  if (!Number.isInteger(policy.length) || policy.length < 8 || policy.length > 128) throw new Error("Password length must be an integer from 8 to 128.");
  for (const key of ["uppercase", "lowercase", "numbers", "symbols", "ambiguous"] as const) {
    if (typeof policy[key] !== "boolean") throw new Error(`${key} must be true or false.`);
  }
  if (typeof policy.symbolCharacters !== "string" || !/^[!-~]{1,32}$/.test(policy.symbolCharacters) || /[A-Za-z0-9]/.test(policy.symbolCharacters) || new Set(policy.symbolCharacters).size !== policy.symbolCharacters.length) throw new Error("symbolCharacters must contain 1–32 distinct ASCII symbols.");
  if (typeof policy.excludeCharacters !== "string" || !/^[ -~]{0,94}$/.test(policy.excludeCharacters)) throw new Error("excludeCharacters must contain at most 94 printable ASCII characters.");
  const excluded = policy.excludeCharacters + (policy.ambiguous ? "" : "Il1O0");
  const groups = [[policy.uppercase, "ABCDEFGHIJKLMNOPQRSTUVWXYZ"], [policy.lowercase, "abcdefghijklmnopqrstuvwxyz"], [policy.numbers, "0123456789"], [policy.symbols, policy.symbolCharacters]] as const;
  const required = groups.filter(([enabled]) => enabled);
  if (!required.length || required.some(([, alphabet]) => ![...alphabet].some(c => !excluded.includes(c)))) throw new Error("Password constraints leave a required character type empty.");
  return policy;
}

export function passwordMeetsConstraints(value: string, input: PasswordConstraints): boolean {
  const p = passwordConstraints(input);
  const excluded = p.excludeCharacters + (p.ambiguous ? "" : "Il1O0");
  const groups = [[p.uppercase, "ABCDEFGHIJKLMNOPQRSTUVWXYZ"], [p.lowercase, "abcdefghijklmnopqrstuvwxyz"], [p.numbers, "0123456789"], [p.symbols, p.symbolCharacters]] as const;
  const allowed = groups.filter(([enabled]) => enabled).map(([, chars]) => chars).join("");
  return value.length === p.length && [...value].every(c => allowed.includes(c) && !excluded.includes(c)) && groups.every(([enabled, chars]) => !enabled || [...value].some(c => chars.includes(c)));
}
