#!/usr/bin/env node
/*
  @docreel/mcp: Docreel's MCP server for clients that run servers over stdio
  (Claude Desktop, Cursor, Windsurf, Cline, Zed…).

  It is a thin bridge to Docreel's remote MCP server (https://app.docreel.io/mcp):
  every JSON-RPC message read from stdin is POSTed there with the user's API
  key, and the answer is written back to stdout. The tools, their schemas and
  their checks all live on the remote server, so this package never needs a
  release for a new tool.

  stdout carries protocol messages only; everything else goes to stderr.
*/

import {createInterface} from "node:readline"

const VERSION = "0.1.0"
const DEFAULT_URL = "https://app.docreel.io/mcp"
const API_KEYS_URL = "https://app.docreel.io (project Settings → API and MCP)"
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000

type JsonRpcId = string | number | null
type JsonRpcMessage = {
  jsonrpc?: string
  id?: JsonRpcId
  method?: string
  params?: any
  result?: any
  error?: any
}

const HELP = `Docreel MCP server (stdio) ${VERSION}

Usage:
  DOCREEL_API_KEY=<key> npx -y @docreel/mcp

Options:
  --api-key <key>   Docreel API key (or set DOCREEL_API_KEY)
  --url <url>       Remote MCP endpoint (or set DOCREEL_MCP_URL). Default ${DEFAULT_URL}
  --version         Print the version
  --help            Print this help

Create an API key in Docreel: ${API_KEYS_URL}
Docs: https://docs.docreel.io/mcp
`

const argValue = (args: string[], name: string) => {
  const index = args.indexOf(name)
  if (index >= 0) return args[index + 1]
  const inline = args.find((arg) => arg.startsWith(`${name}=`))
  return inline ? inline.slice(name.length + 1) : undefined
}

const log = (...parts: unknown[]) => {
  process.stderr.write(`[docreel-mcp] ${parts.map(String).join(" ")}\n`)
}

const write = (message: unknown) => {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

const rpcError = (id: JsonRpcId | undefined, code: number, message: string, data?: unknown) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: {code, message, ...(data === undefined ? {} : {data})},
})

const isRequest = (message: JsonRpcMessage) => typeof message.method === "string" && message.id !== undefined && message.id !== null

/** Reads a text/event-stream body and returns the JSON-RPC messages in its data lines. */
const parseEventStream = (text: string): JsonRpcMessage[] => {
  const messages: JsonRpcMessage[] = []
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n")
    if (!data) continue
    try {
      messages.push(JSON.parse(data))
    }
    catch {
      log("Ignoring an event that is not JSON")
    }
  }
  return messages
}

const startBridge = ({apiKey, url}: {apiKey: string | undefined, url: string}) => {
  let protocolVersion: string | undefined
  let sessionId: string | undefined
  let pending = 0
  let inputClosed = false

  const maybeExit = () => {
    if (inputClosed && pending === 0) process.exit(0)
  }

  const forward = async (message: JsonRpcMessage | JsonRpcMessage[]) => {
    const requests = (Array.isArray(message) ? message : [message]).filter(isRequest)
    const answerAll = (code: number, text: string, data?: unknown) => {
      for (const request of requests) write(rpcError(request.id, code, text, data))
    }

    if (!apiKey) {
      answerAll(-32001, `DOCREEL_API_KEY is not set. Create a project API key in Docreel, ${API_KEYS_URL}, and add it to this MCP server's env as DOCREEL_API_KEY.`)
      return
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": `docreel-mcp/${VERSION} (node ${process.version})`,
          ...(protocolVersion ? {"MCP-Protocol-Version": protocolVersion} : {}),
          ...(sessionId ? {"Mcp-Session-Id": sessionId} : {}),
        },
        body: JSON.stringify(message),
        signal: controller.signal,
      })

      sessionId = response.headers.get("mcp-session-id") || sessionId
      const text = await response.text()

      // Docreel's HTTP errors are {"error": {"code", "message"}}; its message says what to do.
      let reason = ""
      try {
        reason = JSON.parse(text)?.error?.message || ""
      }
      catch {}

      if (response.status === 401) {
        answerAll(-32001, `Docreel refused the API key (HTTP 401)${reason ? `: ${reason}` : "."} Check DOCREEL_API_KEY, or create a new key at ${API_KEYS_URL}.`)
        return
      }
      if (response.status === 403) {
        answerAll(-32001, reason || "This Docreel project can't use the API key (HTTP 403). The REST API and MCP server come with the Scale plan.")
        return
      }
      if (response.status === 429) {
        answerAll(-32002, reason || "Docreel's rate limit was reached. Wait a minute and try again.")
        return
      }
      if (!response.ok) {
        answerAll(-32603, `Docreel's MCP server answered HTTP ${response.status}.`, text.slice(0, 500))
        return
      }
      if (!text.trim()) return

      const contentType = response.headers.get("content-type") || ""
      const replies: JsonRpcMessage[] = contentType.includes("text/event-stream")
        ? parseEventStream(text)
        : [JSON.parse(text)].flat()

      for (const reply of replies) {
        // Remember the negotiated version, so later requests carry it as the spec asks.
        if (reply?.result?.protocolVersion && !protocolVersion) protocolVersion = reply.result.protocolVersion
        write(reply)
      }
    }
    catch (error: any) {
      const reason = error?.name === "AbortError" ? `timed out after ${REQUEST_TIMEOUT_MS / 1000}s` : (error?.message || String(error))
      log(`Request to ${url} failed: ${reason}`)
      answerAll(-32603, `Could not reach Docreel (${url}): ${reason}`)
    }
    finally {
      clearTimeout(timer)
    }
  }

  const lines = createInterface({input: process.stdin, crlfDelay: Infinity})

  lines.on("line", (line) => {
    if (!line.trim()) return

    let message: JsonRpcMessage | JsonRpcMessage[]
    try {
      message = JSON.parse(line)
    }
    catch {
      write(rpcError(null, -32700, "Parse error: each line must be one JSON-RPC message."))
      return
    }

    // Answers to server-initiated requests: Docreel sends none, so there is nothing to pass on.
    const list = Array.isArray(message) ? message : [message]
    if (list.every((item) => item && item.method === undefined)) return

    pending += 1
    forward(message).finally(() => {
      pending -= 1
      maybeExit()
    })
  })

  lines.on("close", () => {
    inputClosed = true
    maybeExit()
  })
}

const main = () => {
  const args = process.argv.slice(2)

  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP)
    return
  }
  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`${VERSION}\n`)
    return
  }

  const apiKey = (argValue(args, "--api-key") || process.env.DOCREEL_API_KEY || "").trim() || undefined
  const url = (argValue(args, "--url") || process.env.DOCREEL_MCP_URL || DEFAULT_URL).trim()

  if (!apiKey) {
    log(`DOCREEL_API_KEY is not set. Create an API key at ${API_KEYS_URL}`)
  }
  log(`Docreel MCP ${VERSION} bridging stdio to ${url}`)

  startBridge({apiKey, url})
}

main()
