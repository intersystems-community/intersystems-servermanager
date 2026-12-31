// Saved credentials may only be sent to addresses (and OAuth2 authorities) which the user has approved for them
import { IJSONServerSpec } from "@intersystems-community/intersystems-servermanager";
import * as vscode from "vscode";
import { legacyEmbeddedServer } from "./api/getServerSpec";
import { urlHost } from "./atelier";

interface IHostRecord {
	/** The address the credential was saved for */
	savedFor?: string;
	approved: string[];
}

// Not asked again until settings change or the window reloads
const declined = new Set<string>();

export function forgetDeclinedHosts(): void {
	declined.clear();
}

export function hostsSecretKey(credentialKey: string): string {
	return `${credentialKey}:hosts`;
}

/** The address of a definition, followed by its OAuth2 authority if it has one. */
function targetsOf(setting?: IJSONServerSpec): string[] {
	if (!setting?.webServer) {
		return [];
	}
	const { host, port } = setting.webServer;
	const scheme = setting.webServer.scheme || "http";
	const address = `${scheme}://${urlHost(host)}:${port || (scheme === "https" ? 443 : 80)}`.toLowerCase();
	return setting.oauth2 ? [address, `OAuth2 authority ${setting.oauth2.authority.replace(/\/+$/, "")}`] : [address];
}

function definition(name: string, scope?: vscode.ConfigurationScope): IJSONServerSpec | undefined {
	return vscode.workspace.getConfiguration("intersystems.servers", scope).get<IJSONServerSpec>(name) || legacyEmbeddedServer(name);
}

/** The targets from User settings, which a workspace cannot change. */
function userTargets(name: string): string[] {
	return targetsOf(vscode.workspace.getConfiguration("intersystems.servers").inspect<IJSONServerSpec>(name)?.globalValue);
}

/** Every target that `name` can refer to in this window. */
function windowTargets(name: string): string[] {
	const targets = targetsOf(definition(name));
	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		targets.push(...targetsOf(definition(name, folder)));
		// A folder name can also stand for its objectscript.conn server. Docker ones are always local.
		const conn = vscode.workspace.getConfiguration("objectscript.conn", folder);
		if (folder.name === name && !conn.get("server") && !conn.get("docker-compose") && conn.get("host")) {
			targets.push(`${conn.get("https") ? "https" : "http"}://${conn.get("host")}:${conn.get("port")}`.toLowerCase());
		}
	}
	return [...new Set(targets)];
}

async function readRecord(secretStorage: vscode.SecretStorage, credentialKey: string): Promise<IHostRecord | undefined> {
	const raw = await secretStorage.get(hostsSecretKey(credentialKey));
	return raw ? JSON.parse(raw) : undefined;
}

async function writeRecord(secretStorage: vscode.SecretStorage, credentialKey: string, record: IHostRecord): Promise<void> {
	await secretStorage.store(hostsSecretKey(credentialKey), JSON.stringify(record));
}

/** Start the record of a newly-entered credential, which was entered for the unscoped definition of `name`. */
export async function recordHosts(secretStorage: vscode.SecretStorage, credentialKey: string, name: string): Promise<void> {
	const approved = targetsOf(definition(name));
	await writeRecord(secretStorage, credentialKey, { savedFor: approved[0], approved });
}

async function checkHosts(secretStorage: vscode.SecretStorage, credentialKey: string, name: string) {
	const targets = windowTargets(name);
	let record = await readRecord(secretStorage, credentialKey);
	if (!record) {
		// Saved before records were kept. Trust the User definition, else what is in use now.
		const user = userTargets(name);
		const approved = user.length ? user : targets;
		record = { savedFor: approved[0], approved };
		await writeRecord(secretStorage, credentialKey, record);
	}
	const { approved } = record;
	return { record, missing: targets.filter((target) => !approved.includes(target)) };
}

export async function hostsApproved(secretStorage: vscode.SecretStorage, credentialKey: string, name: string): Promise<boolean> {
	return (await checkHosts(secretStorage, credentialKey, name)).missing.length === 0;
}

/** Ask the user to approve any target not yet approved. Returns false if they decline. */
export async function approveHosts(secretStorage: vscode.SecretStorage, credentialKey: string, name: string, userName: string): Promise<boolean> {
	const { record, missing } = await checkHosts(secretStorage, credentialKey, name);
	if (!missing.length) {
		return true;
	}
	const declineKey = `${credentialKey} ${missing.join(" ")}`;
	if (declined.has(declineKey)) {
		return false;
	}
	const choice = await vscode.window.showWarningMessage(
		`Send the credential of '${userName}' on server '${name}' to a new destination?`,
		{ modal: true, detail: `New:\n${missing.join("\n")}\n\nAlready approved:\n${record.approved.join("\n")}` },
		"Allow",
	);
	if (choice !== "Allow") {
		declined.add(declineKey);
		return false;
	}
	await writeRecord(secretStorage, credentialKey, { ...record, approved: [...record.approved, ...missing] });
	return true;
}

/**
 * Whether rejection by `webServer` says nothing about the credential, because it was saved for
 * a different address which is still defined.
 */
export async function savedForElsewhere(
	secretStorage: vscode.SecretStorage,
	credentialKey: string,
	name: string,
	webServer: IJSONServerSpec["webServer"],
): Promise<boolean> {
	const savedFor = (await readRecord(secretStorage, credentialKey))?.savedFor;
	return savedFor !== undefined && savedFor !== targetsOf({ webServer })[0] && [...userTargets(name), ...windowTargets(name)].includes(savedFor);
}
