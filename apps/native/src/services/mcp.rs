//! Loopback MCP transport for src/editor/agent/desktopAgent.ts.
use super::*;

const LEGACY: [&str; 4] = ["2025-06-18", "2025-11-25", "2025-03-26", "2024-11-05"];
const MODERN: &str = "2026-07-28";

#[derive(Default)]
pub(super) struct Agent {
    tools: Vec<Value>,
}

impl Page {
    pub(super) fn agent_command(self: &Arc<Self>, op: &str, data: &Value) -> Value {
        if op == "tools" {
            let mut agent = self.agent.lock().unwrap();
            agent.tools = data
                .as_array()
                .into_iter()
                .flatten()
                .filter(|t| t["name"].as_str().is_some())
                .cloned()
                .collect();
            return Value::Null;
        }
        let requested = data == true;
        let mut error = String::new();
        if !requested {
            self.hub.reloading_agent.store(false, Ordering::Release);
            *self.hub.agent_listener.lock().unwrap() = None;
        } else if self.hub.agent_listener.lock().unwrap().is_none() {
            if std::env::var("OIP_MCP").as_deref() == Ok("0") {
                error = "Agent connections disabled by OIP_MCP".into();
            } else if confirm(
                "Allow agent connections for this editor session?\n\nAny program on this computer can read and edit the open project and operate its simulation without another prompt. Only enable this while you trust the other programs on this computer.",
                &mut error,
            ) {
                let mut listener = self.hub.agent_listener.lock().unwrap();
                if self.open.load(Ordering::Acquire) {
                    match Listener::start_hub(&self.hub, 5189, serve) {
                        Ok(l) => *listener = Some(l),
                        Err(e) => error = e,
                    }
                }
            }
        }
        let enabled = self.hub.agent_listener.lock().unwrap().is_some();
        json!({"enabled":enabled,"url":"http://127.0.0.1:5189/mcp","error":error})
    }
}

fn project_tool_definitions() -> [Value; 2] {
    [
        json!({
            "name": "list_projects",
            "description": "List recent and default-folder projects, marking the currently open one. Use open_project with a name or path from here.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": { "readOnlyHint": true }
        }),
        json!({
            "name": "open_project",
            "description": "Open a project by name or absolute folder path, or pass create=true to start a new empty project of that name under the default projects folder.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project": { "type": "string", "description": "project name (from list_projects or new name with create=true) or absolute folder path" },
                    "create": { "type": "boolean", "description": "true to create a new empty project named `project`" }
                },
                "required": ["project"],
                "additionalProperties": false
            }
        }),
    ]
}

struct ReloadGuard<'a>(&'a AtomicBool);
impl Drop for ReloadGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn reload_into(page: &Page, op: &str, args: Value, grant: &AtomicBool) -> Result<bool, String> {
    let old_key = page.key.clone();
    page.hub.reloading_agent.store(true, Ordering::Release);
    let _guard = ReloadGuard(&page.hub.reloading_agent);
    if let Some(reply) = page.ask("shell", json!({"op": op, "args": args})) {
        if reply["ok"] != true {
            return Err(reply["error"].as_str().unwrap_or("Project request failed").into());
        }
        if reply["text"] == "already" {
            return Ok(true);
        }
    }
    let deadline = Instant::now() + Duration::from_secs(60);
    while Instant::now() < deadline {
        if !grant.load(Ordering::Acquire) {
            return Err("Agent connections were turned off".into());
        }
        let ready = page
            .hub
            .page
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|cur| cur.key != old_key && !cur.agent.lock().unwrap().tools.is_empty());
        if ready {
            return Ok(false);
        }
        thread::sleep(Duration::from_millis(50));
    }
    Err("The editor did not come back within 60 s".into())
}

fn run_project_tool(page: &Page, name: &str, args: &Value, grant: &AtomicBool) -> Option<Value> {
    let projects = page.hub.projects.as_deref()?;
    let ok_json = |v: Value| {
        json!({"ok": true, "text": serde_json::to_string_pretty(&v).unwrap_or_else(|_| v.to_string())})
    };
    match name {
        "list_projects" => Some(ok_json(projects.list_projects())),
        "open_project" => {
            let query = args["project"].as_str().unwrap_or("").trim();
            if query.is_empty() {
                return Some(json!({"ok": false, "error": "'project' must be a non-empty name or folder path"}));
            }
            if args["create"].as_bool() == Some(true) {
                return match reload_into(page, "newProject", json!({"name": query}), grant) {
                    Ok(_) => Some(ok_json(json!({
                        "created": query,
                        "path": projects.newest_project_path(),
                    }))),
                    Err(error) => Some(json!({"ok": false, "error": error})),
                };
            }
            let (root, proj_name, unasked) = match projects.resolve_project(query) {
                Ok(found) => found,
                Err(error) => return Some(json!({"ok": false, "error": error})),
            };
            if !unasked {
                let mut err = String::new();
                let msg = format!("Allow the connected agent to open project \"{proj_name}\"?\n\n{root}");
                if !confirm(&msg, &mut err) {
                    let why = if err.is_empty() {
                        format!("the user declined to open {root}")
                    } else {
                        err
                    };
                    return Some(json!({"ok": false, "error": why}));
                }
            }
            if let Err(error) = projects.grant_root(&root) {
                return Some(json!({"ok": false, "error": error}));
            }
            match reload_into(page, "openFolder", json!({"root": root}), grant) {
                Ok(already) => {
                    let mut info = json!({"opened": proj_name, "path": root});
                    if already {
                        info["note"] = "it was already the open project".into();
                    }
                    Some(ok_json(info))
                }
                Err(error) => Some(json!({"ok": false, "error": error})),
            }
        }
        _ => None,
    }
}

fn rpc_error(id: &Value, code: i32, message: &str) -> Value {
    json!({"id":id,"jsonrpc":"2.0","error":{"code":code,"message":message}})
}

fn serve(page: Arc<Page>, mut req: Request, grant: Arc<AtomicBool>) {
    if req.url() != "/mcp" {
        return respond(req, 404, Value::Null);
    }
    if req.header("Origin").is_some() {
        return respond(req, 403, Value::Null);
    }
    if req.method() != "POST" {
        return respond_with(req, 405, Value::Null, &[("Allow", "POST")]);
    }
    if !is_json(&req) {
        return respond(req, 415, Value::Null);
    }
    let Some(msg) = body(&mut req, 8 << 20) else {
        return respond(req, 400, rpc_error(&Value::Null, -32700, "Invalid JSON"));
    };
    let id = &msg["id"];
    let Some(method) = msg["method"].as_str().filter(|_| !id.is_null()) else {
        return respond(req, 202, Value::Null);
    };
    let params = &msg["params"];
    let meta = &params["_meta"];
    let version = meta["io.modelcontextprotocol/protocolVersion"].as_str();
    let h = req.header("MCP-Protocol-Version");
    let modern = match version.or(h) {
        Some(MODERN) => true,
        Some(v) if !LEGACY.contains(&v) => {
            return respond(
                req,
                400,
                rpc_error(id, -32022, "Unsupported protocol version"),
            );
        }
        _ => false,
    };
    if modern {
        if version.is_none() || !meta["io.modelcontextprotocol/clientCapabilities"].is_object() {
            return respond(req, 400, rpc_error(id, -32602, "Missing client metadata"));
        }
        if version != h
            || req.header("MCP-Method") != Some(method)
            || (method == "tools/call" && req.header("MCP-Name") != params["name"].as_str())
        {
            return respond(req, 400, rpc_error(id, -32020, "MCP header mismatch"));
        }
    }
    if !grant.load(Ordering::Acquire) {
        return respond(req, 403, Value::Null);
    }
    let info = json!({"name":"open-industry-project","title":"Open Industry Project","version":env!("OIP_BUILD_VERSION")});
    let mut result = match method {
        "initialize" => {
            let version = params["protocolVersion"]
                .as_str()
                .filter(|s| LEGACY.contains(s))
                .unwrap_or(LEGACY[0]);
            json!({"protocolVersion":version,"serverInfo":info,"capabilities":{"tools":{"listChanged":false}}})
        }
        "server/discover" => {
            let versions = [&[MODERN][..], &LEGACY[..]].concat();
            json!({"supportedVersions":versions,"capabilities":{"tools":{}}})
        }
        "ping" => json!({}),
        "tools/list" | "tools/call" => {
            // A client can connect before the editor finishes loading its tools chunk.
            for _ in 0..100 {
                if !grant.load(Ordering::Acquire) {
                    return respond(req, 403, Value::Null);
                }
                if !page.agent.lock().unwrap().tools.is_empty() {
                    break;
                }
                thread::sleep(Duration::from_millis(50));
            }
            let agent = page.agent.lock().unwrap();
            if agent.tools.is_empty() {
                drop(agent);
                return respond(req, 200, rpc_error(id, -32603, "Editor is unavailable"));
            }
            if method == "tools/list" {
                let mut tools = agent.tools.clone();
                drop(agent);
                if page.hub.projects.is_some() {
                    tools.extend(project_tool_definitions());
                }
                json!({"tools":tools})
            } else {
                let name = &params["name"];
                let name_str = name.as_str().unwrap_or("");
                let is_project_tool = page.hub.projects.is_some()
                    && matches!(name_str, "list_projects" | "open_project");
                let known = is_project_tool || agent.tools.iter().any(|tool| &tool["name"] == name);
                drop(agent);
                if !known {
                    return respond(
                        req,
                        if modern { 400 } else { 200 },
                        rpc_error(id, -32602, "Unknown tool"),
                    );
                }
                if !grant.load(Ordering::Acquire) {
                    return respond(req, 403, Value::Null);
                }
                let args = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let reply = if is_project_tool {
                    run_project_tool(&page, name_str, &args, &grant)
                } else {
                    page.ask("call", json!({"name":name,"args":args}))
                };
                let Some(reply) = reply else {
                    return respond(req, 200, rpc_error(id, -32603, "Editor did not answer"));
                };
                let ok = reply["ok"] == true;
                let mut content =
                    vec![json!({"type":"text","text":reply[if ok {"text"} else {"error"}]})];
                for img in reply["images"].as_array().into_iter().flatten() {
                    content.push(
                        json!({"type":"image","mimeType":img["mimeType"],"data":img["data"]}),
                    );
                }
                json!({"content":content,"isError":!ok})
            }
        }
        _ => {
            return respond(
                req,
                if modern { 404 } else { 200 },
                rpc_error(id, -32601, "Unknown method"),
            );
        }
    };
    if modern && method != "initialize" {
        result["resultType"] = "complete".into();
        result["_meta"] = json!({"io.modelcontextprotocol/serverInfo":info});
        // Protocol 2026-07-28 requires cache hints on these results. The tools come from
        // the loaded editor, so the cache is private and stale at once.
        if matches!(method, "server/discover" | "tools/list") {
            result["ttlMs"] = 0.into();
            result["cacheScope"] = "private".into();
        }
    }
    if !grant.load(Ordering::Acquire) {
        return respond(req, 403, Value::Null);
    }
    respond(req, 200, json!({"jsonrpc":"2.0","id":id,"result":result}))
}

#[cfg(test)]
mod tests {
    use super::super::tests::http;
    use super::*;
    #[test]
    fn browser_requests_fail_and_only_editor_tools_dispatch() {
        let (page, rx) = Page::new("test");
        page.agent_command(
            "tools",
            &json!([{"name":"get_context"},{"name":"capture_view"},{"name":"import_asset"}]),
        );
        let list = json!({"jsonrpc":"2.0","method":"tools/list","id":3});
        assert_eq!(
            http(
                &page,
                "/mcp",
                "Origin: https://example.invalid\r\n",
                list.clone(),
                serve
            )
            .0,
            403
        );
        let (status, listed) = http(&page, "/mcp", "", list, serve);
        assert_eq!(status, 200);
        assert_eq!(
            listed["result"]["tools"],
            json!([{"name":"get_context"},{"name":"capture_view"},{"name":"import_asset"}])
        );
        let call =
            json!({"jsonrpc":"2.0","method":"tools/call","params":{"name":"unknown_tool"},"id":4});
        assert_eq!(
            http(&page, "/mcp", "", call, serve).1["error"]["code"],
            -32602
        );
        let editor = page.clone();
        let answer = thread::spawn(move || {
            let e = rx.recv_timeout(Duration::from_secs(3)).unwrap();
            assert_eq!(e[0], "call");
            assert_eq!(e[1]["name"], "get_context");
            let n = e[1]["id"].as_u64().unwrap();
            editor
                .calls
                .lock()
                .unwrap()
                .remove(&n)
                .unwrap()
                .send(json!({"ok":true,"text":"ready"}))
                .unwrap();
        });
        let call = json!({"jsonrpc":"2.0","method":"tools/call","params":{"name":"get_context","arguments":{}},"id":"answer"});
        let result = http(&page, "/mcp", "", call, serve).1;
        answer.join().unwrap();
        assert_eq!(result["id"], "answer");
        assert_eq!(result["result"]["content"][0]["text"], "ready");
    }

    #[test]
    fn modern_requests_must_match_the_headers() {
        let (page, _rx) = Page::new("test");
        let msg = json!({"jsonrpc":"2.0","id":1,"method":"ping","params":{"_meta":{
            "io.modelcontextprotocol/protocolVersion":MODERN,"io.modelcontextprotocol/clientCapabilities":{}
        }}});
        assert_eq!(
            http(&page, "/mcp", "", msg.clone(), serve).1["error"]["code"],
            -32020
        );
        let headers = format!("MCP-Protocol-Version: {MODERN}\r\nMCP-Method: ping\r\n");
        let reply = http(&page, "/mcp", &headers, msg, serve).1;
        assert_eq!(reply["result"]["resultType"], "complete");
        let version = reply["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["version"]
            .as_str()
            .unwrap();
        assert_eq!(version, env!("OIP_BUILD_VERSION"));
        assert_ne!(version, "0.1.0");
    }

    #[test]
    fn modern_cacheable_results_carry_cache_hints() {
        let (page, _rx) = Page::new("test");
        page.agent_command("tools", &json!([{"name":"get_context"}]));
        for method in ["server/discover", "tools/list"] {
            let msg = json!({"jsonrpc":"2.0","id":1,"method":method,"params":{"_meta":{
                "io.modelcontextprotocol/protocolVersion":MODERN,"io.modelcontextprotocol/clientCapabilities":{}
            }}});
            let headers = format!("MCP-Protocol-Version: {MODERN}\r\nMCP-Method: {method}\r\n");
            let (status, reply) = http(&page, "/mcp", &headers, msg, serve);
            assert_eq!(status, 200, "{method}");
            assert_eq!(reply["result"]["ttlMs"], 0, "{method}");
            assert_eq!(reply["result"]["cacheScope"], "private", "{method}");
        }
    }
}
