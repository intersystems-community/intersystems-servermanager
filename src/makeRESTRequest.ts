// Derived from
//  https://github.com/intersystems/language-server/blob/bdeea88d1900a3aff35d5ac373436899f3904a7e/server/src/server.ts

import axios, { AxiosRequestConfig, AxiosResponse } from "axios";
import * as vscode from "vscode";
import { NormalizedServerSpec } from "./api/getServerSpec";
import { atelierTarget } from "./atelier";
import { AUTHENTICATION_PROVIDER, ServerManagerAuthenticationProvider } from "./authenticationProvider";
import { getAccountFromParts } from "./commonActivate";

export interface IServerSession {
	serverName: string;
	username: string;
	webServer: NormalizedServerSpec["webServer"];
	cookies: string[];
}

export const serverSessions = new Map<string, IServerSession>();

export interface IAtelierRESTEndpoint {
	apiVersion: number;
	namespace: string;
	path: string;
}

function updateCookies(oldCookies: string[], newCookies: string[]): string[] {
	newCookies.forEach((header) => {
		const [cookie] = header.split(";"); // Drop attributes such as Path and HttpOnly
		const [cookieName] = cookie.split("=");
		const index = oldCookies.findIndex((el) => el.startsWith(`${cookieName}=`));
		if (index >= 0) {
			oldCookies[index] = cookie;
		} else {
			oldCookies.push(cookie);
		}
	});
	return oldCookies;
}

// Include the address, since a name can refer to different servers in different scopes
function sessionKey(name: string, { scheme, host, port, pathPrefix }: NormalizedServerSpec["webServer"]): string {
	return `${name}@${scheme}://${host}:${port}${pathPrefix}`;
}

/**
 * Make a REST request to an InterSystems server.
 *
 * @param method The REST method.
 * @param server The server to send the request to.
 * @param endpoint Optional endpoint object. If omitted the request will be to /api/atelier/
 * @param data Optional request data. Usually passed for POST requests.
 */
export async function makeRESTRequest(
	method: "HEAD" | "GET" | "POST",
	server: NormalizedServerSpec,
	endpoint?: IAtelierRESTEndpoint,
	data?: any,
): Promise<AxiosResponse> {

	// Get the cookies
	const key = sessionKey(server.name, server.webServer);
	let cookies: string[] = serverSessions.get(key)?.cookies ?? [];

	// Build the URL
	const { url, httpsAgent } = atelierTarget(server.webServer);

	const request: AxiosRequestConfig & { headers: Record<string, string>, data?: any, [key: string]: any } = {
		httpsAgent,
		headers: {},
		method,
		url: encodeURI(endpoint ? url + "v" + String(endpoint.apiVersion) + "/" + endpoint.namespace + endpoint.path : url),
		validateStatus: (status) => {
			return status < 500;
		},
		withCredentials: true,
	};
	if (data !== undefined) {
		request.headers["Content-Type"] = "application/json";
		request.data = data;
	}
	// Make the request
	try {
		let respdata;
		// Make the request w/ cookies if applicable
		if (cookies.length > 0 || !server.auth.username) {
			request.headers.Cookie = cookies.join("; ");
			respdata = await axios.request(request);
			if (respdata?.status === 401) {
				delete request.headers.Cookie;
				respdata = undefined;
			}
		}
		// Make the request w/ credentials
		if (respdata === undefined) {
			await resolveCredentials(server);
			if (!server.auth.resolved()) {
				throw Error("Internal error: Credentials were not resolved");
			}
			for (const [k, v] of Object.entries(server.auth.credentials)) {
				if (typeof v === "object") {
					request[k] = Object.assign({}, request[k], v);
				} else {
					request[k] = v;
				}
			}
			respdata = await axios.request(request);
			if (respdata.status === 401) {
				ServerManagerAuthenticationProvider.checkedTokens.delete(ServerManagerAuthenticationProvider.sessionId(server.name, server.auth.username));
			}
		}
		cookies = updateCookies(cookies, respdata.headers["set-cookie"] || []);
		// Only store the session for a server the first time because subsequent requests
		// to a server with no username defined must not lose initially-recorded username
		const session = serverSessions.get(key);
		if (!session) {
			serverSessions.set(key, { serverName: server.name, username: server.auth.username, webServer: server.webServer, cookies });
		} else {
			serverSessions.set(key, { ...session, cookies });
		}
		return respdata;
	} catch (error) {
		// Stringify and re-throw error
		throw stringifyError(error);
	}
}

/**
 * Attempt to log out of our session on an InterSystems server.
 *
 * @param server The name and address of the server to send the request to.
 */
export async function logout({ serverName, webServer }: Pick<IServerSession, "serverName" | "webServer">) {

	// Get the cookies
	const cookies: string[] = serverSessions.get(sessionKey(serverName, webServer))?.cookies ?? [];

	const { url, httpsAgent } = atelierTarget(webServer);
	// Make the request but don't do anything with the response or any errors
	try {
		await axios.request(
			{
				httpsAgent,
				method: "HEAD",
				headers: {
					Cookie: cookies.join("; "),
				},
				url: encodeURI(url + "?CacheLogout=end"),
				validateStatus: (status) => {
					return status < 500;
				},
				withCredentials: true,
			},
		);
	} catch { }
}

async function resolveCredentials(spec: NormalizedServerSpec): Promise<void> {
	// This arises if setting says to use authentication provider
	if (!spec.auth.resolved()) {
		const scopes = [spec.name, spec.auth.username];
		const account = getAccountFromParts(spec.name, spec.auth.username);
		let session = await vscode.authentication.getSession(
			AUTHENTICATION_PROVIDER,
			scopes,
			{ silent: true, account },
		);
		if (!session) {
			session = await vscode.authentication.getSession(
				AUTHENTICATION_PROVIDER,
				scopes,
				{ createIfNone: true, account },
			);
		}
		if (session) {
			spec.auth.resolve({
				accessToken: session.accessToken,
				username: session.scopes[1],
			});
		}
	}
}

/**
 * Return a string representation of `error`.
 * If `error` is `undefined`, returns the empty string.
 * Borrowed from `vscode-objectscript:/src/utils/index.ts`
 */
function stringifyError(error: any): string {
	try {
		if (Array.isArray(error?.errors)) {
			// Need to stringify the inner errors of an AggregateError
			const errs = error.errors.map(stringifyError).filter((s: string) => s != "");
			return errs.length ? `AggregateError:\n- ${errs.join("\n- ")}` : "";
		}
		return (
			error == undefined
				? ""
				: typeof error == "string"
					? error
					: error instanceof Error
						? error.toString()
						: JSON.stringify(error)
		).trim();
	} catch {
		// Need to catch errors from JSON.stringify()
		return "";
	}
}
