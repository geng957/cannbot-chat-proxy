// Adapted from mushroomfu/cannbot-cc-router at 2e765ff, MIT (LICENSE-router.txt). Chat only.
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { GATEWAY_BASE_URL } from './provider.mjs';
class BodyTooLargeError extends Error {
}

function secretsEqual(actual, expected) {
    if (!actual?.startsWith("Bearer ")) return false;
    const provided = Buffer.from(actual.slice("Bearer ".length));
    const wanted = Buffer.from(expected);
    return provided.length === wanted.length && timingSafeEqual(provided, wanted);
}

function collectBody(incoming, maximum) {
    return new Promise((resolve, reject)=>{
        const chunks = [];
        let size = 0;
        let settled = false;
        incoming.on("data", (chunk)=>{
            if (settled) return;
            size += chunk.byteLength;
            if (size > maximum) {
                settled = true;
                reject(new BodyTooLargeError("Request body is too large"));
                incoming.resume();
                return;
            }
            chunks.push(chunk);
        });
        incoming.once("end", ()=>{
            if (!settled) resolve(Buffer.concat(chunks));
        });
        incoming.once("error", (error)=>{
            if (!settled) reject(error);
        });
    });
}

function upstreamHeaders(incoming, credentials, body) {
    const headers = {
        'content-type': 'application/json'
    };
    if (incoming.accept) headers.accept = incoming.accept;
    headers.authorization = `Bearer ${credentials.accessToken}`;
    headers["x-api-vkey"] = credentials.virtualKey;
    headers["content-length"] = String(body.byteLength);
    return headers;
}

function makeUpstreamRequest(options, incomingHeaders, body) {
    return options.readCredentials().then((credentials)=>new Promise((resolve, reject)=>{
            const target = new URL(GATEWAY_BASE_URL + '/chat/completions');
            const outgoing = httpsRequest({
                protocol: target.protocol,
                hostname: target.hostname,
                port: target.port || undefined,
                method: "POST",
                path: `${target.pathname}${target.search}`,
                headers: upstreamHeaders(incomingHeaders, credentials, body),
                timeout: 300000
            }, resolve);
            outgoing.once("timeout", ()=>outgoing.destroy(new Error("timeout")));
            outgoing.once("error", reject);
            outgoing.end(body);
        }));
}

function drainResponse(upstream) {
    if (upstream.complete) return Promise.resolve();
    return new Promise((resolve, reject)=>{
        upstream.once("end", resolve);
        upstream.once("error", reject);
        upstream.resume();
    });
}

function copyResponse(upstream, response) {
    response.statusCode = upstream.statusCode ?? 502;
    for (const [name, value] of Object.entries(upstream.headers)){
        if (value !== undefined && [
            'content-type',
            'content-encoding',
            'retry-after',
            'cache-control'
        ].includes(name.toLowerCase())) response.setHeader(name, value);
    }
    upstream.once('error', ()=>response.destroy());
    response.once('close', ()=>upstream.destroy());
    upstream.pipe(response);
}

function unauthorized(response) {
    response.writeHead(401, {
        "content-type": "application/json"
    });
    response.end('{"error":"unauthorized"}');
}

export function createShim(options) {
    const host = "127.0.0.1";
    const port = options.port ?? 0;
    const maximumBodyBytes = options.maxBodyBytes ?? 10 * 1024 * 1024;
    let boundAddress;
    let refreshPromise;
    const refreshOnce = async ()=>{
        if (!refreshPromise) {
            refreshPromise = options.refreshCredentials().finally(()=>{
                refreshPromise = undefined;
            });
        }
        await refreshPromise;
    };
    const server = createServer(async (incoming, response)=>{
        if (incoming.headers.origin !== undefined) {
            response.writeHead(403).end();
            return;
        }
        const pathname = (incoming.url ?? '/').split('?')[0];
        if (incoming.method === "GET" && pathname === "/health") {
            response.writeHead(200, {
                "content-type": "application/json"
            });
            response.end(JSON.stringify({
                status: "ok"
            }));
            return;
        }
        if (incoming.method === "GET" && pathname === "/v1/models") {
            if (!secretsEqual(incoming.headers.authorization, options.localSecret)) {
                unauthorized(response);
                return;
            }
            response.writeHead(200, {
                "content-type": "application/json"
            });
            response.end(JSON.stringify({
                object: "list",
                data: options.models.map((model)=>({
                        id: model,
                        display_name: `Cannbot · ${model}`,
                        object: "model",
                        owned_by: "cannbot"
                    }))
            }));
            return;
        }
        const isCannbot = incoming.method === "POST" && pathname === "/v1/chat/completions";
        if (!isCannbot) {
            response.writeHead(404).end();
            return;
        }
        if (!secretsEqual(incoming.headers.authorization, options.localSecret)) {
            unauthorized(response);
            return;
        }
        try {
            const collected = await collectBody(incoming, maximumBodyBytes);
            let input;
            try {
                input = JSON.parse(collected.toString('utf8'));
            } catch  {}
            if (!input || !options.models.includes(input.model) || !Array.isArray(input.messages)) {
                response.writeHead(400, {
                    'content-type': 'application/json'
                }).end(JSON.stringify({
                    error: 'Use a model from /v1/models and a messages array'
                }));
                return;
            }
            let upstream = await makeUpstreamRequest(options, incoming.headers, collected);
            if (upstream.statusCode === 401) {
                await drainResponse(upstream);
                await refreshOnce();
                upstream = await makeUpstreamRequest(options, incoming.headers, collected);
            }
            const code = upstream.statusCode ?? 502;
            // Do not forward error bodies or redirects from the upstream.
            if (code < 200 || code >= 300) {
                upstream.destroy();
                response.writeHead(code >= 400 ? code : 502, {
                    "content-type": "application/json"
                });
                response.end(JSON.stringify({
                    error: {
                        message: "Upstream request failed",
                        status: code
                    }
                }));
                return;
            }
            copyResponse(upstream, response);
        } catch (error) {
            if (error instanceof BodyTooLargeError) {
                response.writeHead(413, {
                    "content-type": "application/json"
                });
                response.end('{"error":"request_too_large"}');
                return;
            }
            if (!response.headersSent) {
                response.writeHead(502, {
                    "content-type": "application/json"
                });
            }
            response.end('{"error":"upstream_failure"}');
        }
    });
    return {
        listen: ()=>new Promise((resolve, reject)=>{
                server.once("error", reject);
                server.listen(port, host, ()=>{
                    server.off("error", reject);
                    const address = server.address();
                    if (!address || typeof address === "string") {
                        reject(new Error("Shim did not bind a TCP address"));
                        return;
                    }
                    boundAddress = {
                        host,
                        port: address.port
                    };
                    resolve(boundAddress);
                });
            }),
        close: ()=>new Promise((resolve, reject)=>{
                if (!server.listening) {
                    boundAddress = undefined;
                    resolve();
                    return;
                }
                server.close((error)=>{
                    if (error) reject(error);
                    else {
                        boundAddress = undefined;
                        resolve();
                    }
                });
            }),
        address: ()=>boundAddress
    };
}
