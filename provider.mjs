// Adapted from fengz72/pi-cannbot at 3d698a6, MIT (LICENSE-provider.txt). Node native fetch.
import { networkInterfaces } from "node:os";
const cannbotFetch = globalThis.fetch;
const withoutRedirects = (send)=>(url, init)=>send(url, {
            ...init,
            redirect: 'error'
        });
export const GATEWAY_BASE_URL = "https://cannbot.hicann.cn/gateway/compatible-mode/v1";
export const AUTH_URL = "https://cannbot.hicann.cn/cannbot/api/auth/authenticate";
export const CATALOG_URL = "https://cannbot.hicann.cn/cannbot/api/models/list?page=1&size=100";
const DEFAULT_EXPIRES_IN_SECONDS = 86_400;
const AUTH_TIMEOUT_MS = 8_000;
const CATALOG_TIMEOUT_MS = 15_000;
const buildModel = (m)=>m;

export function primaryMac() {
    const iface = Object.values(networkInterfaces()).flat().find((info)=>info && !info.internal && info.mac && info.mac !== "00:00:00:00:00:00");
    return iface?.mac ?? "00:00:00:00:00:00";
}

function withTimeout(timeoutMs, signal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([
        signal,
        timeout
    ]) : timeout;
}

async function readJson(response, operation) {
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`CANNBOT ${operation} failed: HTTP ${response.status}`);
    }
    try {
        return await response.json();
    } catch (error) {
        if (error instanceof SyntaxError) throw new Error(`CANNBOT ${operation} failed: invalid JSON`);
        throw error;
    }
}

export async function authenticate(rawVk, signal, fetchFn = cannbotFetch) {
    const vk = rawVk.trim();
    if (!vk) throw new Error("CANNBOT Virtual Key is required");
    const res = await withoutRedirects(fetchFn)(AUTH_URL, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-api-vkey": vk
        },
        body: JSON.stringify({
            type: "cli",
            mac: primaryMac()
        }),
        signal: withTimeout(AUTH_TIMEOUT_MS, signal)
    });
    const data = await readJson(res, "authentication");
    if (typeof data?.accessToken !== "string" || !data.accessToken) {
        throw new Error("CANNBOT authentication failed: response has no accessToken");
    }
    const expiresIn = typeof data.expiresIn === "number" && Number.isFinite(data.expiresIn) && data.expiresIn > 0 ? data.expiresIn : DEFAULT_EXPIRES_IN_SECONDS;
    return {
        access: data.accessToken,
        expires: Date.now() + expiresIn * 1000
    };
}

export function parseCatalog(rows) {
    const seen = new Set();
    const models = [];
    for (const row of rows){
        if (typeof row?.model !== "string") continue;
        const id = row.model.trim();
        if (!id || seen.has(id) || row.status !== undefined && row.status !== 1) continue;
        seen.add(id);
        models.push(buildModel({
            id,
            name: typeof row.title === "string" ? row.title.trim() || id : id,
            contextWindow: row.contextLength,
            maxTokens: row.maxTokens
        }));
    }
    return models;
}

export async function fetchCatalog(access, signal, fetchFn = cannbotFetch) {
    const request = withoutRedirects(fetchFn);
    const deadline = withTimeout(CATALOG_TIMEOUT_MS, signal);
    const url = new URL(CATALOG_URL);
    const rows = [];
    let pages = 1;
    for(let page = 1; page <= pages; page++){
        deadline.throwIfAborted();
        url.searchParams.set("page", String(page));
        const res = await request(url.href, {
            headers: {
                authorization: `Bearer ${access}`
            },
            signal: deadline
        });
        deadline.throwIfAborted();
        const data = await readJson(res, "catalog");
        if (!Array.isArray(data?.models) || data.page !== undefined && data.page !== page) {
            throw new Error("CANNBOT catalog: invalid page");
        }
        if (page === 1) pages = data.totalPages ?? 1;
        if (!Number.isSafeInteger(pages) || pages > 100 || pages < 0 || pages > 1 && !data.models.length) {
            throw new Error("CANNBOT catalog: invalid pagination");
        }
        rows.push(...data.models);
    }
    const models = parseCatalog(rows);
    if (!models.length) throw new Error("CANNBOT catalog: no usable models");
    return models;
}
