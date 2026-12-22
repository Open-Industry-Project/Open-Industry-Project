//! OPC UA to a PLC's own server. src/core/io/opcUa.ts says which node each tag is and what a value means.
//!
//! Connections are unsecured: security policy None and an anonymous session, as a test bench or a soft PLC on
//! the same computer uses. The dock says so.
use super::*;
use ::opcua::{
    client::{
        ClientBuilder, IdentityToken, Session, UARequest,
        services::{Browse, BrowseNext, Read, Write},
    },
    crypto::{CertificateStore, CertificateStoreConfig},
    types::{
        ApplicationType, Array, AttributeId, BrowseDescription, BrowseDirection, BrowseResult, ByteString, DataValue,
        EndpointDescription, Error, Identifier, MessageSecurityMode, NodeClass, NodeId, NumericRange, ReadValueId,
        ReferenceDescription, StatusCode, UserTokenType, Variant, VariantScalarTypeId, WriteValue,
    },
};
use std::{future::Future, sync::Weak};

/// The threads of every OPC UA connection, client and server.
pub(super) fn runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread().worker_threads(2).thread_name("OPC UA").enable_all().build().unwrap()
    })
}

/// A browse goes this deep and lists this many nodes, so a very large server cannot hold a connect forever.
const MAX_DEPTH: usize = 12;
const MAX_NODES: usize = 20_000;
const BATCH: usize = 200;
const MAX_ROOTS: usize = 16;
/// A server sends this many references of a node at a time. A larger answer is slow to build.
const MAX_REFERENCES: u32 = 1000;
/// The editor has switched the PLC's outputs off long before.
const CYCLE: Duration = Duration::from_secs(5);
/// A PLC with a large tree can take longer than a cycle to answer.
const BROWSE: Duration = Duration::from_secs(30);
const PROGRESS: Duration = Duration::from_millis(250);

const OBJECTS: u32 = 85;
const HIERARCHICAL: u32 = 33;
const HAS_SUBTYPE: u32 = 45;
const HAS_PROPERTY: u32 = 46;
const ENUMERATION: u32 = 29;
/// BaseDataType, Number, Integer and UInteger, which do not say what a value is.
const ABSTRACT: [u32; 4] = [24, 26, 27, 28];

fn standard(id: u32) -> NodeId {
    NodeId::new(0, id)
}

/// A NodeId as the editor writes it, always with its namespace.
fn id_text(id: &NodeId) -> String {
    format!("ns={};{}", id.namespace, id.identifier)
}

/// A NodeId from the editor. The server answers that it has no such node when the text is not one.
fn node_id(text: &str) -> NodeId {
    text.parse().unwrap_or_else(|_| NodeId::null())
}

fn attribute(node: &NodeId, attribute: AttributeId) -> ReadValueId {
    ReadValueId { node_id: node.clone(), attribute_id: attribute as u32, ..Default::default() }
}

/// The name of a status, without the bits that say more about it.
fn status_name(status: StatusCode) -> String {
    if status.is_good() { "Good".into() } else { status.sub_code().to_string() }
}

/// A value from the editor as an OPC UA built-in type (Part 6, 5.1.2).
pub(super) fn to_variant(builtin: u64, value: &Value) -> Option<Variant> {
    let n = number(value);
    Some(match builtin {
        1 => Variant::Boolean(truth(value)),
        2 => Variant::SByte(n as i8),
        3 => Variant::Byte(n as u8),
        4 => Variant::Int16(n as i16),
        5 => Variant::UInt16(n as u16),
        6 => Variant::Int32(n as i32),
        7 => Variant::UInt32(n as u32),
        10 => Variant::Float(n as f32),
        11 => Variant::Double(n),
        12 => Variant::String(value.as_str().unwrap_or("").into()),
        _ => return None,
    })
}

/// A value for the editor. Null for a type that no tag carries.
pub(super) fn to_json(value: &Variant) -> Value {
    match value {
        Variant::Boolean(v) => json!(v),
        Variant::SByte(v) => json!(v),
        Variant::Byte(v) => json!(v),
        Variant::Int16(v) => json!(v),
        Variant::UInt16(v) => json!(v),
        Variant::Int32(v) => json!(v),
        Variant::UInt32(v) => json!(v),
        Variant::Float(v) => json!(v),
        Variant::Double(v) => json!(v),
        Variant::String(v) => json!(v.value()),
        _ => Value::Null,
    }
}

pub(super) fn builtin(value: &Variant) -> u64 {
    value.scalar_type_id().map_or(0, |id| id as u64)
}

/// Why a request failed, in one line.
fn explain(e: &Error, endpoint: &str) -> String {
    let status = e.status();
    let name = status_name(status);
    match status {
        StatusCode::BadIdentityTokenInvalid | StatusCode::BadIdentityTokenRejected | StatusCode::BadUserAccessDenied => {
            format!("the PLC refused an anonymous login ({name})")
        }
        StatusCode::BadSecurityPolicyRejected | StatusCode::BadSecurityModeRejected => SECURED.into(),
        StatusCode::BadCommunicationError
        | StatusCode::BadConnectionClosed
        | StatusCode::BadConnectionRejected
        | StatusCode::BadNotConnected
        | StatusCode::BadTcpInternalError
        | StatusCode::BadTimeout => format!("nothing answered at {endpoint}"),
        _ => format!("the PLC answered {name}"),
    }
}

const SECURED: &str = "the PLC only accepts secured connections: allow the \"None\" security policy on its OPC UA server to connect without certificates";

/// Where a browse starts.
enum Root {
    Path(Vec<String>),
    Id(String),
}

fn roots(value: Option<&Value>) -> Option<Vec<Root>> {
    let Some(value) = value.filter(|value| !value.is_null()) else { return Some(Vec::new()) };
    let name = |v: &Value| v.as_str().filter(|s| !s.is_empty() && s.len() <= 512).map(String::from);
    let roots = value.as_array().filter(|roots| roots.len() <= MAX_ROOTS)?;
    let root = |root: &Value| match root["path"].as_array() {
        Some(path) if !path.is_empty() => path.iter().map(name).collect::<Option<_>>().map(Root::Path),
        Some(_) => None,
        None => name(&root["nodeId"]).map(Root::Id),
    };
    roots.iter().map(root).collect()
}

/// A node to browse, with the browse names that lead to it.
#[derive(Clone)]
struct Place {
    id: NodeId,
    path: Vec<String>,
}

impl Place {
    fn name(&self) -> String {
        if self.path.is_empty() { "Objects".into() } else { self.path.join(".") }
    }
}

/// One element of an array node: an index for each dimension, counted from 0.
fn element(item: &Value) -> Result<Option<(NumericRange, usize)>, String> {
    let Some(range) = item.get("indexRange") else { return Ok(None) };
    let text = range.as_str().unwrap_or("");
    let single = !text.is_empty() && text.split(',').all(|part| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit()));
    let parsed = single.then(|| text.parse().ok()).flatten();
    let range = parsed.ok_or_else(|| format!("{} is not the index of an array element", range.as_str().map_or(range.to_string(), String::from)))?;
    Ok(Some((range, text.split(',').count())))
}

/// How many nodes the server takes in one request.
#[derive(Clone, Copy)]
struct Limits {
    read: usize,
    write: usize,
    browse: usize,
}

pub(super) struct Link {
    endpoint: EndpointDescription,
    session: Mutex<Option<Arc<Session>>>,
    limits: Mutex<Limits>,
    /// The built-in type that each DataType comes down to.
    types: Mutex<HashMap<NodeId, u32>>,
    closed: AtomicBool,
    /// Says that the PLC went away.
    lost: Box<dyn Fn(&str) + Send + Sync>,
}

impl Client for Link {
    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        if let Some(session) = self.session.lock().unwrap().take() {
            runtime().block_on(end(session));
        }
    }
}

async fn end(session: Arc<Session>) {
    let _ = tokio::time::timeout(Duration::from_secs(1), session.disconnect()).await;
}

async fn within<T>(limit: Duration, request: impl Future<Output = Result<T, Error>>) -> Result<T, Error> {
    let late = |_| Err(Error::new(StatusCode::BadTimeout, "no answer in time"));
    tokio::time::timeout(limit, request).await.unwrap_or_else(late)
}

fn client() -> ::opcua::client::Client {
    let config = ClientBuilder::new()
        .application_name("Open Industry Project")
        .application_uri("urn:open-industry-project:client")
        .product_uri("urn:open-industry-project")
        .session_name("Open Industry Project")
        .session_retry_limit(0)
        .request_timeout(CYCLE)
        // One browse answer or one array can be large.
        .max_array_length(1 << 20)
        .max_string_length(1 << 20)
        .max_message_size(64 << 20)
        .max_chunk_count(2048)
        .into_config();
    // Without a certificate, and without the folder that the library would otherwise keep them in.
    ::opcua::client::Client::new_with_certificate_store(config, CertificateStore::new_in_memory(CertificateStoreConfig::default()))
}

impl Link {
    /// Connect and open an anonymous session. `Err` is the answer for the page.
    async fn connect(url: &str, lost: Box<dyn Fn(&str) + Send + Sync>) -> Result<Arc<Self>, Value> {
        let say = |e: Error| error(explain(&e, url));
        let client = client();
        let offered = within(CYCLE, client.get_endpoints(url, &[], &[])).await.map_err(say)?;
        // A discovery server holds the standard port on some computers. It has no tags.
        if offered.iter().any(|e| e.server.application_type == ApplicationType::DiscoveryServer) {
            let servers = within(CYCLE, client.find_servers(url, None, None)).await.unwrap_or_default();
            let servers = servers.iter().filter(|s| !matches!(s.application_type, ApplicationType::DiscoveryServer | ApplicationType::Client));
            let listed = servers.map(|s| {
                let names = [s.application_name.text.as_ref(), s.application_uri.as_ref(), "an OPC UA server"];
                let urls: Vec<_> = s.discovery_urls.iter().flatten().map(|url| url.as_ref().to_string()).collect();
                json!({"name":names.into_iter().find(|name| !name.is_empty()),"urls":urls})
            });
            return Err(json!({"error":"a discovery server, not a PLC","discovery":listed.collect::<Vec<_>>()}));
        }
        let mut open: Vec<_> = offered.into_iter().filter(|e| e.security_mode == MessageSecurityMode::None).collect();
        let anonymous = |e: &EndpointDescription| e.user_identity_tokens.iter().flatten().any(|t| t.token_type == UserTokenType::Anonymous);
        if open.is_empty() {
            return Err(error(SECURED));
        }
        let Some(at) = open.iter().position(anonymous) else {
            return Err(error("the PLC refused an anonymous login (it asks for a user)"));
        };
        // The server may know itself by a name that this computer cannot resolve.
        let endpoint = EndpointDescription { endpoint_url: url.into(), ..open.swap_remove(at) };
        let link = Arc::new(Self {
            endpoint,
            session: Mutex::default(),
            limits: Mutex::new(Limits { read: 0, write: 0, browse: 0 }),
            types: Mutex::default(),
            closed: AtomicBool::new(false),
            lost,
        });
        link.open_session().await.map_err(say)?;
        // OperationLimits: MaxNodesPerRead, MaxNodesPerWrite and MaxNodesPerBrowse. One that is not there is no limit.
        let ids = [11705, 11707, 11710].map(|id| attribute(&standard(id), AttributeId::Value));
        let limits = link.read(&ids).await.unwrap_or_default();
        let limit = |i: usize| match limits.get(i).and_then(|v| v.value.as_ref()) {
            Some(Variant::UInt32(n)) => *n as usize,
            _ => 0,
        };
        *link.limits.lock().unwrap() = Limits { read: limit(0), write: limit(1), browse: limit(2) };
        Ok(link)
    }

    async fn open_session(self: &Arc<Self>) -> Result<(), Error> {
        let (session, events) = client().connect_to_endpoint_directly(self.endpoint.clone(), IdentityToken::Anonymous)?;
        session.disable_reconnects();
        let mut ended = events.spawn();
        let connected = tokio::time::timeout(2 * CYCLE, async {
            tokio::select! {
                up = session.wait_for_connection() => if up { Ok(()) } else { Err(StatusCode::BadConnectionClosed) },
                code = &mut ended => Err(code.unwrap_or(StatusCode::BadUnexpectedError)),
            }
        });
        if let Err(code) = connected.await.unwrap_or(Err(StatusCode::BadTimeout)) {
            // The loop has the reason when the connection ended first.
            let reason = if ended.is_finished() { ended.await.unwrap_or(code) } else { code };
            return Err(Error::new(if reason.is_good() { code } else { reason }, "could not open a session"));
        }
        let id = session.session_id();
        *self.session.lock().unwrap() = Some(session);
        let link = Arc::downgrade(self);
        tokio::spawn(async move {
            let _ = ended.await;
            if let Some(link) = Weak::upgrade(&link) {
                link.drop_session(id, "the connection to the PLC was lost");
            }
        });
        Ok(())
    }

    /// The session is gone. Say so, unless this end closed it or already has another.
    fn drop_session(&self, id: u32, why: &str) {
        let mut session = self.session.lock().unwrap();
        if session.as_ref().is_none_or(|session| session.session_id() != id) {
            return;
        }
        let old = session.take();
        drop(session);
        if let Some(old) = old {
            runtime().spawn(end(old));
        }
        if !self.closed.swap(true, Ordering::AcqRel) {
            (self.lost)(why);
        }
    }

    /// Open another session after a browse request that got no answer. The server may still work on that
    /// request, and it keeps its continuation points until the session ends. It allows only a few of them.
    async fn renew(self: &Arc<Self>) -> Result<(), Error> {
        if let Some(old) = self.session.lock().unwrap().take() {
            tokio::spawn(end(old));
        }
        if self.closed.load(Ordering::Acquire) {
            return Err(Error::new(StatusCode::BadConnectionClosed, NOT_CONNECTED));
        }
        self.open_session().await
    }

    fn session(&self) -> Result<Arc<Session>, Error> {
        self.session.lock().unwrap().clone().ok_or_else(|| Error::new(StatusCode::BadNotConnected, NOT_CONNECTED))
    }

    /// Send a request, and drop the link when the PLC says that the session is over.
    async fn send<R: UARequest>(&self, limit: Duration, request: impl FnOnce(&Session) -> R) -> Result<R::Out, Error> {
        let session = self.session()?;
        let answer = within(limit, request(&session).send(session.channel())).await;
        if let Err(e) = &answer
            && matches!(
                e.status(),
                StatusCode::BadSessionIdInvalid
                    | StatusCode::BadSessionClosed
                    | StatusCode::BadSecureChannelClosed
                    | StatusCode::BadSecureChannelIdInvalid
            )
        {
            self.drop_session(session.session_id(), "the PLC closed the session");
        }
        answer
    }

    async fn read(&self, nodes: &[ReadValueId]) -> Result<Vec<DataValue>, Error> {
        let mut values = Vec::with_capacity(nodes.len());
        let most = self.limits.lock().unwrap().read;
        for part in chunks(nodes, most) {
            let answer = self.send(CYCLE, |s| Read::new(s).nodes_to_read(part.to_vec()).timeout(CYCLE)).await?;
            values.extend(answer.results.unwrap_or_default());
        }
        complete(values, nodes.len())
    }

    async fn write(&self, nodes: &[WriteValue]) -> Result<Vec<StatusCode>, Error> {
        let mut codes = Vec::with_capacity(nodes.len());
        let most = self.limits.lock().unwrap().write;
        for part in chunks(nodes, most) {
            let answer = self.send(CYCLE, |s| Write::new(s).nodes_to_write(part.to_vec()).timeout(CYCLE)).await?;
            codes.extend(answer.results.unwrap_or_default());
        }
        complete(codes, nodes.len())
    }

    async fn browse_once(&self, nodes: Vec<BrowseDescription>) -> Result<Vec<BrowseResult>, Error> {
        let count = nodes.len();
        let request = |s: &Session| Browse::new(s).nodes_to_browse(nodes).max_references_per_node(MAX_REFERENCES).timeout(BROWSE);
        complete(self.send(BROWSE, request).await?.results.unwrap_or_default(), count)
    }

    /// Every reference of a browse result, with the pages that follow it.
    async fn pages(&self, result: BrowseResult) -> Result<Vec<ReferenceDescription>, Error> {
        let mut references = result.references.unwrap_or_default();
        let mut point: ByteString = result.continuation_point;
        while !point.is_null_or_empty() {
            let answer = self.send(BROWSE, |s| BrowseNext::new(s).continuation_points(vec![point]).timeout(BROWSE)).await?;
            let more = complete(answer.results.unwrap_or_default(), 1)?.remove(0);
            // Without this a list that stopped early would look complete.
            if !more.status_code.is_good() {
                return Err(Error::new(more.status_code, "browsing stopped part way"));
            }
            references.extend(more.references.unwrap_or_default());
            point = more.continuation_point;
        }
        Ok(references)
    }

    /// Each place with its references. A place that this session may not browse is left out.
    async fn browse_batch(&self, batch: &[Place]) -> Result<Vec<(usize, Vec<ReferenceDescription>)>, Error> {
        let results = self.browse_once(batch.iter().map(|place| children(&place.id)).collect()).await?;
        let (mut found, mut again) = (Vec::new(), Vec::new());
        for (i, result) in results.into_iter().enumerate() {
            if result.status_code == StatusCode::BadNoContinuationPoints {
                again.push(i);
            } else if result.status_code.is_good() {
                found.push((i, self.pages(result).await?));
            }
        }
        // The server ran out of continuation points. One place at a time, each needs only one.
        for i in again {
            let result = self.browse_once(vec![children(&batch[i].id)]).await?.remove(0);
            if !result.status_code.is_good() {
                return Err(Error::new(result.status_code, "could not browse a node"));
            }
            found.push((i, self.pages(result).await?));
        }
        Ok(found)
    }

    /// Where to start. A path is followed from Objects by its browse names, in any letter case but the exact one
    /// first. A start that the PLC does not have is an error here, or its tags would only read as missing.
    async fn start(&self, roots: &[Root], say: &(dyn Fn(Error) -> String + Sync)) -> Result<Vec<Place>, String> {
        let objects = Place { id: standard(OBJECTS), path: Vec::new() };
        if roots.is_empty() {
            return Ok(vec![objects]);
        }
        let mut places: Vec<(Place, bool)> = Vec::new();
        for root in roots {
            let place = match root {
                Root::Id(text) => {
                    let id = node_id(text);
                    let value = self.read(&[attribute(&id, AttributeId::BrowseName)]).await.map_err(say)?.remove(0);
                    let Some(Variant::QualifiedName(name)) = value.value.as_ref().filter(|_| value.status().is_good()) else {
                        return Err(format!("the PLC has no node {text} to browse from ({})", status_name(value.status())));
                    };
                    Place { id, path: vec![name.name.as_ref().into()] }
                }
                Root::Path(path) => {
                    let mut place = objects.clone();
                    for want in path {
                        let result = self.browse_once(vec![children(&place.id)]).await.map_err(say)?.remove(0);
                        let children = if result.status_code.is_good() { self.pages(result).await.map_err(say)? } else { Vec::new() };
                        let mut found: HashMap<NodeId, String> = children
                            .into_iter()
                            .map(|child| (child.node_id.node_id, child.browse_name.name.as_ref().to_string()))
                            .filter(|(_, name)| name.to_lowercase() == want.to_lowercase())
                            .collect();
                        if found.values().any(|name| name == want) {
                            found.retain(|_, name| name == want);
                        }
                        let count = found.len();
                        let full = [place.path.as_slice(), std::slice::from_ref(want)].concat().join(".");
                        let Some((id, name)) = found.into_iter().next() else {
                            return Err(format!("the PLC has no {full} to browse from"));
                        };
                        if count > 1 {
                            return Err(format!("{full} names {count} nodes on the PLC: browse from its NodeId instead"));
                        }
                        place.path.push(name);
                        place.id = id;
                    }
                    place
                }
            };
            if !places.iter().any(|(other, _)| other.id == place.id) {
                places.push((place, matches!(root, Root::Path(_))));
            }
        }
        // A path below another one would list its variables twice.
        let below = |(inner, from): &(Place, bool)| {
            *from && places.iter().any(|(outer, from)| *from && outer.path.len() < inner.path.len() && inner.path.starts_with(&outer.path))
        };
        Ok(places.iter().filter(|place| !below(place)).map(|(place, _)| place.clone()).collect())
    }

    /// Every variable below the start places, with its path of browse names. Namespace 0 is the server's own
    /// model and is left out, and so are properties. A variable is entered too: a structure's members are below it.
    ///
    /// A batch that gets no answer goes again in halves, on a new session. A single node that gets none twice is
    /// left out and named in `skipped`, so one slow branch does not cost the rest.
    async fn browse(self: &Arc<Self>, roots: &[Root], progress: impl Fn(usize), say: &(dyn Fn(Error) -> String + Sync)) -> Result<Value, String> {
        let mut level = self.start(roots, say).await?;
        let limit = self.limits.lock().unwrap().browse;
        let mut size = if limit > 0 { BATCH.min(limit) } else { BATCH };
        let (mut variables, mut skipped, mut seen, mut told) = (Vec::new(), Vec::new(), 0, Instant::now());
        for _ in 0..MAX_DEPTH {
            let (mut next, mut at, mut tried) = (Vec::new(), 0, false);
            while at < level.len() && seen < MAX_NODES {
                let batch = &level[at..level.len().min(at + size)];
                let found = match self.browse_batch(batch).await {
                    Ok(found) => found,
                    Err(e) if e.status() == StatusCode::BadTimeout => {
                        self.renew().await.map_err(say)?;
                        if batch.len() > 1 {
                            size = batch.len().div_ceil(2);
                        } else if !std::mem::replace(&mut tried, true) {
                            continue;
                        } else {
                            skipped.push(batch[0].name());
                            at += 1;
                            tried = false;
                        }
                        continue;
                    }
                    Err(e) => return Err(say(e)),
                };
                at += batch.len();
                tried = false;
                for (i, references) in found {
                    for child in references {
                        let id = child.node_id.node_id;
                        if id.namespace == 0 || child.reference_type_id == standard(HAS_PROPERTY) {
                            continue;
                        }
                        let path = [batch[i].path.as_slice(), &[child.browse_name.name.as_ref().to_string()]].concat();
                        if child.node_class == NodeClass::Variable {
                            variables.push(json!({"path":path,"nodeId":id_text(&id)}));
                        }
                        if matches!(child.node_class, NodeClass::Object | NodeClass::Variable) {
                            next.push(Place { id, path });
                        }
                        seen += 1;
                    }
                }
                if told.elapsed() >= PROGRESS {
                    told = Instant::now();
                    progress(variables.len());
                }
            }
            level = next;
            if level.is_empty() || seen >= MAX_NODES {
                break;
            }
        }
        Ok(json!({"error":"","variables":variables,"truncated":seen >= MAX_NODES,"skipped":skipped}))
    }

    /// The type of each node, what this user may do with it, and whether it holds one value or an array.
    async fn describe(&self, ids: &[Value]) -> Result<Value, Error> {
        let ids: Vec<_> = ids.iter().map(|id| node_id(id.as_str().unwrap_or(""))).collect();
        let wanted = [AttributeId::DataType, AttributeId::UserAccessLevel, AttributeId::ValueRank, AttributeId::ArrayDimensions];
        let reads: Vec<_> = ids.iter().flat_map(|id| wanted.map(|a| attribute(id, a))).collect();
        let values = self.read(&reads).await?;
        let mut nodes = Vec::new();
        for (id, values) in ids.iter().zip(values.chunks(wanted.len())) {
            let value = |i: usize| values[i].value.as_ref().filter(|_| values[i].status().is_good());
            let data_type = if let Some(Variant::NodeId(id)) = value(0) { Some(id) } else { None };
            let mut kind = 0;
            if let Some(data_type) = data_type {
                kind = self.builtin_of(data_type).await?;
                if kind == 0 {
                    // The type is abstract, so the value has to say.
                    let now = self.read(&[attribute(id, AttributeId::Value)]).await?.remove(0);
                    kind = match now.value.filter(|_| now.status.is_none_or(|s| s.is_good())) {
                        Some(Variant::Array(array)) => array.value_type as u32,
                        Some(value) => builtin(&value) as u32,
                        None => 0,
                    };
                }
            }
            let dims: Vec<Value> = match value(3) {
                Some(Variant::Array(array)) => array.values.iter().map(to_json).collect(),
                _ => Vec::new(),
            };
            nodes.push(json!({
                "dataType": data_type.map_or(String::new(), |id| id_text(id)),
                "builtin": kind,
                "access": if let Some(Variant::Byte(access)) = value(1) { *access } else { 0 },
                "rank": if let Some(Variant::Int32(rank)) = value(2) { *rank } else { -1 },
                "dims": dims,
            }));
        }
        Ok(json!({"error":"","nodes":nodes}))
    }

    /// The built-in type that a DataType comes down to by its supertypes: an alias of Int16 is an Int16, and an
    /// enumeration is an Int32. 0 for an abstract one. Only types of namespace 0 are built in.
    async fn builtin_of(&self, data_type: &NodeId) -> Result<u32, Error> {
        if let Some(known) = self.types.lock().unwrap().get(data_type) {
            return Ok(*known);
        }
        let (mut id, mut found) = (data_type.clone(), 0);
        for _ in 0..MAX_DEPTH {
            if let (0, Identifier::Numeric(n)) = (id.namespace, &id.identifier) {
                match *n {
                    n if ABSTRACT.contains(&n) => break,
                    ENUMERATION => found = VariantScalarTypeId::Int32 as u32,
                    n @ 1..=25 => found = n,
                    _ => {}
                }
                if found != 0 {
                    break;
                }
            }
            let up = BrowseDescription {
                browse_direction: BrowseDirection::Inverse,
                reference_type_id: standard(HAS_SUBTYPE),
                include_subtypes: false,
                ..children(&id)
            };
            let result = self.browse_once(vec![up]).await?.remove(0);
            match result.references.into_iter().flatten().next() {
                Some(parent) => id = parent.node_id.node_id,
                None => break,
            }
        }
        self.types.lock().unwrap().insert(data_type.clone(), found);
        Ok(found)
    }

    /// One cycle: every write, then every read. An element of an array goes as an array of one.
    async fn exchange(&self, writes: &[Value], reads: &[Value], say: &(dyn Fn(Error) -> String + Sync)) -> Result<Value, String> {
        let mut writing = Vec::with_capacity(writes.len());
        for item in writes {
            let mut value = to_variant(item["builtin"].as_u64().unwrap_or(0), &item["value"]).unwrap_or_default();
            let mut index_range = NumericRange::None;
            if let Some((range, rank)) = element(item)? {
                index_range = range;
                if let Some(kind) = value.scalar_type_id() {
                    let dimensions = (rank > 1).then(|| vec![1; rank]);
                    value = Variant::Array(Box::new(Array { value_type: kind, values: vec![value], dimensions }));
                }
            }
            writing.push(WriteValue {
                node_id: node_id(item["nodeId"].as_str().unwrap_or("")),
                attribute_id: AttributeId::Value as u32,
                index_range,
                value: DataValue::value_only(value),
            });
        }
        let mut reading = Vec::with_capacity(reads.len());
        for item in reads {
            let index_range = element(item)?.map_or(NumericRange::None, |(range, _)| range);
            let id = item.as_str().or(item["nodeId"].as_str()).unwrap_or("");
            reading.push(ReadValueId { index_range, ..attribute(&node_id(id), AttributeId::Value) });
        }
        let wrote = self.write(&writing).await.map_err(say)?;
        let read = self.read(&reading).await.map_err(say)?;
        let values = read.iter().zip(&reading).map(|(value, node)| {
            let json = match &value.value {
                Some(Variant::Array(array)) if node.index_range.has_range() => array.values.first().map_or(Value::Null, to_json),
                Some(value) => to_json(value),
                None => Value::Null,
            };
            json!({"value":json,"status":status_name(value.status())})
        });
        Ok(json!({
            "error": "",
            "writes": wrote.into_iter().map(status_name).collect::<Vec<_>>(),
            "reads": values.collect::<Vec<_>>(),
        }))
    }
}

/// Runs of at most `most` items, or one run when there is no limit. None when there are no items.
fn chunks<T>(items: &[T], most: usize) -> std::slice::Chunks<'_, T> {
    items.chunks(if most == 0 { items.len().max(1) } else { most })
}

/// An answer must have a result for each item.
fn complete<T>(results: Vec<T>, count: usize) -> Result<Vec<T>, Error> {
    if results.len() == count { Ok(results) } else { Err(Error::new(StatusCode::BadUnknownResponse, "results are missing")) }
}

fn children(id: &NodeId) -> BrowseDescription {
    BrowseDescription {
        node_id: id.clone(),
        browse_direction: BrowseDirection::Forward,
        reference_type_id: standard(HIERARCHICAL),
        include_subtypes: true,
        node_class_mask: 0,
        result_mask: 63,
    }
}

impl Page {
    pub(super) fn opcua_call(self: &Arc<Self>, call: &str, link: u64, generation: u64, options: &Value) -> Value {
        if call == "open" {
            let url = options["endpoint"].as_str().unwrap_or("");
            let host = url.strip_prefix("opc.tcp://").unwrap_or("");
            if host.is_empty() || url.len() > 512 || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
                let name = if url.is_empty() { "an empty endpoint" } else { url };
                return error(format!("{name} is not an opc.tcp:// address"));
            }
            let page = Arc::downgrade(self);
            let lost = move |why: &str| {
                if let Some(page) = page.upgrade() {
                    page.emit("opcua-closed", json!({"link":link,"why":why}));
                }
            };
            return self.open_client(|c| &c.opcua, (link, generation), &format!("Connect to the OPC UA server at {url}?"), || {
                runtime().block_on(Link::connect(url, Box::new(lost))).map(|link| (link, error("")))
            });
        }
        let Some(client) = self.clients.opcua.get(link).filter(|c| !c.closed.load(Ordering::Acquire)) else {
            return error(NOT_CONNECTED);
        };
        let url = client.endpoint.endpoint_url.as_ref().to_string();
        let say = |e: Error| {
            if client.closed.load(Ordering::Acquire) { NOT_CONNECTED.into() } else { explain(&e, &url) }
        };
        let answer = runtime().block_on(async {
            match call {
                "browse" => {
                    let roots = roots(options.get("roots")).ok_or("the start points are not browse paths or NodeIds")?;
                    let progress = |found| {
                        self.emit("opcua-progress", json!({"link":link,"found":found}));
                    };
                    client.browse(&roots, progress, &say).await
                }
                "describe" => client.describe(list(&options["nodeIds"])).await.map_err(say),
                "exchange" => client.exchange(list(&options["writes"]), list(&options["reads"]), &say).await,
                _ => Err("Unknown OPC UA call".into()),
            }
        });
        answer.unwrap_or_else(error)
    }
}
