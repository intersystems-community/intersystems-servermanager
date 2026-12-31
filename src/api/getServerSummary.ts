import { IJSONServerSpec, IServerName } from "@intersystems-community/intersystems-servermanager";
import * as vscode from "vscode";
import { urlHost } from "../atelier";
import { legacyEmbeddedServer } from "./getServerSpec";

export function getServerSummary(name: string, scope?: vscode.ConfigurationScope): IServerName | undefined {
	// To avoid breaking existing users, continue to return a default server definition even after we dropped that feature
	const server = vscode.workspace.getConfiguration("intersystems.servers", scope).get<IJSONServerSpec>(name) || legacyEmbeddedServer(name);
	if (!server?.webServer) {
		return undefined;
	}
	return { name, description: server.description || "", detail: serverDetail(server), scope };
}

export function serverDetail(connSpec: IJSONServerSpec): string {
	const { host, port, pathPrefix } = connSpec.webServer;
	const scheme = connSpec.webServer.scheme || "http";
	return `${scheme}://${urlHost(host)}:${port || (scheme === "https" ? 443 : 80)}${pathPrefix || ""}/`;
}
