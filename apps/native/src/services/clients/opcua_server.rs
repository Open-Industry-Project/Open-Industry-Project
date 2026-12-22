//! The variables of a simulated PLC, served over OPC UA for a SCADA or an HMI, by the names that the program
//! gives them. src/editor/links/opcUaServer.ts says which are published, as which type, and what a write does.
//!
//! An array is one node with every element, read and written whole or by index range (counted from 0). The
//! elements of a short array are nodes below it too, for a client that cannot send an index range.
//!
//! Unsecured, like the client: security policy None and anonymous sessions. It listens on this computer only,
//! unless the user turns the network on.
use super::*;
use super::opcua::{builtin, runtime, to_json, to_variant};
use ::opcua;
use async_trait::async_trait;
use opcua::{
    nodes::{AccessLevel, ObjectBuilder, VariableBuilder},
    server::{
        diagnostics::NamespaceMetadata, CreateMonitoredItem, ServerBuilder, ServerEndpoint, ServerHandle,
        address_space::AddressSpace,
        node_manager::{
            ParsedReadValueId, RequestContext, ServerContext, TypeTreeForUser, TypeTreeForUserStatic, TypeTreeReadContext, WriteNode,
            memory::{CoreNodeManagerBuilder, InMemoryNodeManager, InMemoryNodeManagerBuilder, InMemoryNodeManagerImpl},
        },
    },
    sync::RwLock,
    types::{
        Array, AttributeId, DataValue, NodeId, NumericRange, ObjectTypeId, QualifiedName, StatusCode, TimestampsToReturn, Variant,
        VariableTypeId, VariantScalarTypeId,
    },
};
use std::collections::HashSet;

/// The application's own namespace, which is always number 1.
const URI: &str = "urn:open-industry-project:simulator";
const NAMESPACE: u16 = 1;
/// The editor sends values ten times a second.
const SAMPLING_MS: f64 = 50.0;
/// A client reads and writes an array in one message.
const MAX_ELEMENTS: usize = 65536;

fn id(name: &str) -> NodeId {
    NodeId::new(NAMESPACE, name)
}

/// `Main.T1` of `Main.T1.Q`, or nothing for a name without a dot.
fn folder_of(name: &str) -> &str {
    name.rsplit_once('.').map_or("", |(folder, _)| folder)
}

struct Shape {
    /// The first and last index of each dimension, as the program counts.
    dims: Vec<(i64, i64)>,
    sizes: Vec<usize>,
}

impl Shape {
    fn new(dims: &Value) -> Option<Self> {
        let dims: Vec<_> = list(dims).iter().map(|d| Some((d["lo"].as_i64()?, d["hi"].as_i64()?))).collect::<Option<_>>()?;
        let sizes: Vec<_> = dims.iter().map(|(lo, hi)| usize::try_from(hi.checked_sub(*lo)?).ok()?.checked_add(1)).collect::<Option<_>>()?;
        let count = sizes.iter().try_fold(1usize, |n, size| n.checked_mul(*size))?;
        (!dims.is_empty() && count <= MAX_ELEMENTS).then_some(Self { dims, sizes })
    }

    fn count(&self) -> usize {
        self.sizes.iter().product()
    }

    /// Where an element is among the values, which run with the last index fastest.
    fn offset(&self, index: &str) -> Option<usize> {
        let at: Vec<i64> = index.split(',').map(|n| n.parse().ok()).collect::<Option<_>>()?;
        if at.len() != self.dims.len() {
            return None;
        }
        at.iter().zip(&self.dims).zip(&self.sizes).try_fold(0, |offset, ((n, (lo, hi)), size)| {
            (lo..=hi).contains(&n).then(|| offset * size + (n - lo) as usize)
        })
    }

    /// The index of the element at `offset`, as the program writes it.
    fn index(&self, mut offset: usize) -> String {
        let mut at = Vec::new();
        for ((lo, _), size) in self.dims.iter().zip(&self.sizes).rev() {
            at.push((lo + (offset % size) as i64).to_string());
            offset /= size;
        }
        at.reverse();
        at.join(",")
    }

    /// The offsets that an index range covers and the size of that block. A read may ask past the end.
    fn range(&self, range: &NumericRange, reading: bool) -> Result<(Vec<usize>, Vec<u32>), StatusCode> {
        let one = std::slice::from_ref(range);
        let parts = match range {
            NumericRange::None => return Ok(((0..self.count()).collect(), self.sizes.iter().map(|n| *n as u32).collect())),
            NumericRange::MultipleRanges(parts) => parts,
            _ => one,
        };
        if parts.len() != self.sizes.len() {
            return Err(StatusCode::BadIndexRangeInvalid);
        }
        let (mut offsets, mut block) = (vec![0], Vec::new());
        for (part, size) in parts.iter().zip(&self.sizes) {
            let (lo, hi) = match part {
                NumericRange::Index(n) => (*n as usize, *n as usize),
                NumericRange::Range(lo, hi) if lo < hi => (*lo as usize, *hi as usize),
                _ => return Err(StatusCode::BadIndexRangeInvalid),
            };
            if lo >= *size || (hi >= *size && !reading) {
                return Err(StatusCode::BadIndexRangeNoData);
            }
            let hi = hi.min(size - 1);
            offsets = offsets.iter().flat_map(|offset| (lo..=hi).map(move |n| offset * size + n)).collect();
            block.push((hi - lo + 1) as u32);
        }
        Ok((offsets, block))
    }
}

/// `Main.Lane` and `3` of `Main.Lane[3]`.
fn element(name: &str) -> Option<(&str, &str)> {
    name.strip_suffix(']')?.rsplit_once('[').filter(|(array, _)| !array.is_empty())
}

struct Var {
    builtin: u64,
    writable: bool,
    value: Variant,
    /// The array that this is an element of, and which one.
    of: Option<(String, usize)>,
}

struct ArrayVar {
    kind: VariantScalarTypeId,
    writable: bool,
    shape: Shape,
    values: Vec<Variant>,
    /// Whether the editor has sent values.
    filled: bool,
}

#[derive(Default)]
struct Tags {
    vars: HashMap<String, Var>,
    arrays: HashMap<String, ArrayVar>,
    folders: HashSet<String>,
    /// While the program does not run, reads say so and writes are refused.
    running: bool,
}

impl Tags {
    fn read(&self, node: &NodeId, range: &NumericRange) -> Result<Variant, StatusCode> {
        let name = node.as_string_id();
        if let Some(var) = self.vars.get(name) {
            return if !self.running {
                Err(StatusCode::BadOutOfService)
            } else {
                var.value.range_of(range)
            };
        }
        // A folder has no value.
        let array = self.arrays.get(name).ok_or(StatusCode::BadAttributeIdInvalid)?;
        if !self.running {
            return Err(StatusCode::BadOutOfService);
        }
        if !array.filled {
            return Err(StatusCode::BadWaitingForInitialData);
        }
        let (offsets, block) = array.shape.range(range, true)?;
        let values = offsets.into_iter().map(|i| array.values[i].clone()).collect();
        let dimensions = (block.len() > 1).then_some(block);
        Ok(Variant::Array(Box::new(Array { value_type: array.kind, values, dimensions })))
    }

    /// Set a value by name. The nodes that changed go into `changed`.
    fn set(&mut self, name: &str, value: &Value, changed: &mut HashSet<String>) {
        if let Some(var) = self.vars.get_mut(name) {
            let Some(value) = to_variant(var.builtin, value) else { return };
            if let Some((array, i)) = &var.of
                && let Some(array) = self.arrays.get_mut(array)
            {
                array.values[*i] = value.clone();
                array.filled = true;
            }
            changed.extend(var.of.iter().map(|(array, _)| array.clone()));
            var.value = value;
            changed.insert(name.into());
        } else if let Some((name, index)) = element(name)
            && let Some(array) = self.arrays.get_mut(name)
            && let Some(i) = array.shape.offset(index)
            && let Some(value) = to_variant(array.kind as u64, value)
        {
            array.values[i] = value;
            array.filled = true;
            changed.insert(name.into());
        }
    }

    /// Take a client's write. What it wrote, by the program's names.
    fn write(&mut self, node: &NodeId, value: &Variant, range: &NumericRange) -> Result<Vec<(String, Variant)>, StatusCode> {
        let name = node.as_string_id().to_string();
        if let Some(var) = self.vars.get_mut(&name) {
            if !self.running {
                return Err(StatusCode::BadInvalidState);
            }
            if range.has_range() {
                return Err(StatusCode::BadIndexRangeInvalid);
            }
            if builtin(value) != var.builtin {
                return Err(StatusCode::BadTypeMismatch);
            }
            var.value = value.clone();
            if let Some((array, i)) = &var.of
                && let Some(array) = self.arrays.get_mut(array)
            {
                array.values[*i] = value.clone();
                array.filled = true;
            }
            return Ok(vec![(name, value.clone())]);
        }
        let array = self.arrays.get_mut(&name).ok_or(StatusCode::BadNotWritable)?;
        if !self.running || !array.filled {
            return Err(StatusCode::BadInvalidState);
        }
        let Variant::Array(new) = value else { return Err(StatusCode::BadTypeMismatch) };
        if new.value_type != array.kind {
            return Err(StatusCode::BadTypeMismatch);
        }
        let (offsets, _) = array.shape.range(range, false)?;
        if new.values.len() != offsets.len() {
            return Err(if range.has_range() { StatusCode::BadIndexRangeInvalid } else { StatusCode::BadTypeMismatch });
        }
        let mut wrote = Vec::new();
        for (i, value) in offsets.into_iter().zip(&new.values) {
            array.values[i] = value.clone();
            let element = format!("{name}[{}]", array.shape.index(i));
            if let Some(var) = self.vars.get_mut(&element) {
                var.value = value.clone();
            }
            wrote.push((element, value.clone()));
        }
        Ok(wrote)
    }
}

trait StringId {
    /// The text of a string id. Every node of this server has one.
    fn as_string_id(&self) -> &str;
}

impl StringId for NodeId {
    fn as_string_id(&self) -> &str {
        match &self.identifier {
            opcua::types::Identifier::String(text) => text.as_ref(),
            _ => "",
        }
    }
}

fn data_value(value: Result<Variant, StatusCode>) -> DataValue {
    match value {
        Ok(value) => DataValue::new_now(value),
        Err(status) => DataValue::new_now_status(Variant::Empty, status),
    }
}

/// The sessions that have browsed, read or written. The library does not tell of a session before that, and it
/// drops a session when it ends.
type Sessions = Arc<Mutex<Vec<Visitor>>>;

struct Visitor {
    session: u32,
    /// The client's name, or nothing once its session ended.
    name: Box<dyn Fn() -> Option<String> + Send>,
}

fn note(sessions: &Sessions, context: &RequestContext) {
    let mut sessions = sessions.lock().unwrap();
    if sessions.iter().any(|known| known.session == context.session_id) {
        return;
    }
    let session = Arc::downgrade(&context.session);
    let name = move || {
        let session = session.upgrade()?;
        let session = session.read();
        let client = session.application_description();
        let names = [client.application_name.text.as_ref(), client.application_uri.as_ref(), "a client"];
        names.into_iter().find(|name| !name.is_empty()).map(String::from)
    };
    sessions.push(Visitor { session: context.session_id, name: Box::new(name) });
}

/// A browse asks for the type tree, which shows a client that only looks around.
struct Watcher(Sessions);

impl TypeTreeForUser for Watcher {
    fn get_type_tree_for_user<'a>(&'a self, context: &'a RequestContext) -> Box<dyn TypeTreeReadContext + 'a> {
        note(&self.0, context);
        Box::new(context.type_tree.read())
    }

    fn get_type_tree_static(&self, context: &RequestContext) -> Arc<dyn TypeTreeForUserStatic> {
        context.type_tree.clone()
    }
}

/// Takes the names and values of one write. An array can be thousands of them.
type OnWrite = Box<dyn Fn(Vec<Value>) + Send + Sync>;

struct Nodes {
    tags: Arc<Mutex<Tags>>,
    sessions: Sessions,
    on_write: OnWrite,
}

#[async_trait]
impl InMemoryNodeManagerImpl for Nodes {
    async fn init(&self, _: &mut AddressSpace, _: ServerContext) {}

    fn name(&self) -> &str {
        "PLC"
    }

    fn namespaces(&self) -> Vec<NamespaceMetadata> {
        vec![NamespaceMetadata { namespace_uri: URI.into(), namespace_index: NAMESPACE, ..Default::default() }]
    }

    async fn read_values(
        &self,
        context: &RequestContext,
        address_space: &RwLock<AddressSpace>,
        nodes: &[&ParsedReadValueId],
        _: f64,
        timestamps: TimestampsToReturn,
    ) -> Vec<DataValue> {
        note(&self.sessions, context);
        let address_space = address_space.read();
        let tags = self.tags.lock().unwrap();
        let read = |node: &&ParsedReadValueId| {
            let value = address_space.validate_node_read(context, node).and_then(|_| tags.read(&node.node_id, &node.index_range));
            let mut value = data_value(value);
            if !matches!(timestamps, TimestampsToReturn::Source | TimestampsToReturn::Both) {
                value.source_timestamp = None;
            }
            if !matches!(timestamps, TimestampsToReturn::Server | TimestampsToReturn::Both) {
                value.server_timestamp = None;
            }
            value
        };
        nodes.iter().map(read).collect()
    }

    async fn create_value_monitored_items(
        &self,
        context: &RequestContext,
        address_space: &RwLock<AddressSpace>,
        items: &mut [&mut &mut CreateMonitoredItem],
    ) {
        note(&self.sessions, context);
        let address_space = address_space.read();
        let tags = self.tags.lock().unwrap();
        for item in items {
            let node = item.item_to_monitor();
            let status = match address_space.validate_node_read(context, node) {
                Err(status) => status,
                // The library would cut a wrong block out of an array of several dimensions.
                Ok(_) if matches!(node.index_range, NumericRange::MultipleRanges(_)) => StatusCode::BadIndexRangeInvalid,
                Ok(_) => {
                    // The library cuts the index range out of the whole value.
                    let value = data_value(tags.read(&node.node_id, &NumericRange::None));
                    item.set_initial_value(value);
                    StatusCode::Good
                }
            };
            item.set_status(status);
        }
    }

    async fn write(&self, context: &RequestContext, address_space: &RwLock<AddressSpace>, nodes: &mut [&mut WriteNode]) -> Result<(), StatusCode> {
        note(&self.sessions, context);
        for node in nodes {
            let write = node.value();
            let allowed = {
                let mut address_space = address_space.write();
                address_space.validate_node_write(context, write, &*context.type_tree.read()).map(|_| ())
            };
            let wrote = allowed.and_then(|()| {
                if write.attribute_id != AttributeId::Value {
                    return Err(StatusCode::BadNotWritable);
                }
                let value = write.value.value.as_ref().ok_or(StatusCode::BadTypeMismatch)?;
                self.tags.lock().unwrap().write(&write.node_id, value, &write.index_range)
            });
            let status = match wrote {
                Ok(wrote) => {
                    let mut changed: HashSet<String> = wrote.iter().map(|(name, _)| name.clone()).collect();
                    changed.extend(wrote.iter().filter_map(|(name, _)| element(name)).map(|(array, _)| array.into()));
                    notify(&context.subscriptions, &self.tags, &changed);
                    (self.on_write)(wrote.iter().map(|(name, value)| json!({"name":name,"value":to_json(value)})).collect());
                    StatusCode::Good
                }
                Err(status) => status,
            };
            node.set_status(status);
        }
        Ok(())
    }
}

/// Send the value of each of these nodes to the clients that follow it.
fn notify(subscriptions: &opcua::server::SubscriptionCache, tags: &Mutex<Tags>, names: &HashSet<String>) {
    let ids: Vec<_> = names.iter().map(|name| id(name)).collect();
    subscriptions.maybe_notify(ids.iter().map(|id| (id, AttributeId::Value)), |node, _, _, _| {
        Some(data_value(tags.lock().unwrap().read(node, &NumericRange::None)))
    });
}

pub(super) struct Server {
    handle: ServerHandle,
    tags: Arc<Mutex<Tags>>,
    nodes: Arc<InMemoryNodeManager<Nodes>>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Client for Server {
    fn close(&self) {
        self.handle.cancel();
        if let Some(mut task) = self.task.lock().unwrap().take() {
            // The port is free once the task ends.
            runtime().block_on(async {
                if tokio::time::timeout(Duration::from_secs(1), &mut task).await.is_err() {
                    task.abort();
                    let _ = task.await;
                }
            });
        }
    }
}

#[cfg(windows)]
fn host_name() -> Option<String> {
    std::env::var("COMPUTERNAME").ok()
}
#[cfg(unix)]
fn host_name() -> Option<String> {
    let mut name = [0u8; 256];
    // SAFETY: The length leaves room for a zero at the end.
    (unsafe { libc::gethostname(name.as_mut_ptr().cast(), name.len() - 1) } == 0)
        .then(|| String::from_utf8_lossy(name.split(|c| *c == 0).next().unwrap_or(&[])).into_owned())
}

impl Server {
    /// Listen on `port`. The server and its address.
    fn start(port: u16, network: bool, on_write: OnWrite, on_clients: Box<dyn Fn(Vec<String>) + Send + Sync>) -> Result<(Arc<Self>, String), String> {
        let _runtime = runtime().enter();
        let listener = std::net::TcpListener::bind((if network { "0.0.0.0" } else { "127.0.0.1" }, port))
            .and_then(|listener| {
                listener.set_nonblocking(true)?;
                tokio::net::TcpListener::from_std(listener)
            })
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::AddrInUse => format!("port {port} is already in use{}", if network { "" } else { " on this machine" }),
                std::io::ErrorKind::PermissionDenied => format!("port {port} may not be opened by this user"),
                _ => format!("could not listen on port {port}: {e}"),
            })?;
        // A client connects to the address in the server's own list, so that has to be one that works.
        let host = if network { host_name().filter(|name| !name.is_empty()).unwrap_or("localhost".into()) } else { "127.0.0.1".into() };
        let endpoint = format!("opc.tcp://{host}:{port}");
        let tags = Arc::new(Mutex::new(Tags::default()));
        let sessions = Sessions::default();
        let nodes = Nodes { tags: tags.clone(), sessions: sessions.clone(), on_write };
        let build = move |context: ServerContext, address_space: &mut AddressSpace| {
            let index = context.type_tree.write().namespaces_mut().add_namespace(URI);
            debug_assert_eq!(index, NAMESPACE);
            address_space.add_namespace(URI, index);
            // Everything is in one place below Objects.
            object(address_space, "", "PLC", &NodeId::new(0, 85u32));
            nodes
        };
        let mut builder = ServerBuilder::new()
            .without_node_managers()
            .with_node_manager(InMemoryNodeManagerBuilder::new(CoreNodeManagerBuilder))
            .with_node_manager(InMemoryNodeManagerBuilder::new(build))
            .with_type_tree_getter(Arc::new(Watcher(sessions.clone())))
            .application_name("Open Industry Project simulator")
            .application_uri(URI)
            .product_uri("urn:open-industry-project")
            .host(host)
            .port(port)
            // Nothing is ever written here: there is no certificate to keep.
            .pki_dir(std::env::temp_dir().join("oip-opcua"))
            .create_sample_keypair(false)
            .discovery_urls(vec![endpoint.clone()])
            .add_endpoint("none", ServerEndpoint::new_none("/", &["ANONYMOUS".into()]))
            .max_sessions(100)
            .max_array_length(MAX_ELEMENTS)
            .max_string_length(1 << 20)
            .max_message_size(16 << 20)
            .max_chunk_count(512)
            .subscription_poll_interval_ms(SAMPLING_MS as u64);
        let limits = &mut builder.limits_mut().subscriptions;
        limits.min_sampling_interval_ms = SAMPLING_MS;
        limits.min_publishing_interval_ms = SAMPLING_MS;
        let (server, handle) = builder.build()?;
        let nodes = handle.node_managers().get_of_type::<InMemoryNodeManager<Nodes>>().ok_or("the server has no nodes")?;
        let task = tokio::spawn(async move {
            tokio::select! {
                _ = server.run_with(listener) => {}
                () = watch_clients(sessions, on_clients) => {}
            }
        });
        Ok((Arc::new(Self { handle, tags, nodes, task: Mutex::new(Some(task)) }), endpoint))
    }

    /// Publish exactly these variables and arrays. One that keeps its name, type and access keeps its node, and
    /// with it every subscription of a client.
    fn define(&self, nodes: &[Value], arrays: &[Value]) {
        let known = |item: &Value| {
            let (name, builtin) = (item["name"].as_str()?, item["builtin"].as_u64()?);
            (!name.is_empty() && to_variant(builtin, &Value::Null).is_some()).then(|| (name.to_string(), builtin, item["writable"] == true))
        };
        let want: HashMap<_, _> = nodes.iter().filter_map(|node| known(node).map(|(name, b, w)| (name, (b, w, &node["value"])))).collect();
        let want_arrays: HashMap<_, _> = arrays
            .iter()
            .filter_map(|array| {
                let (name, builtin, writable) = known(array)?;
                // It would be the same node as the variable.
                (!want.contains_key(&name)).then_some((name, (builtin, writable, Shape::new(&array["dims"])?)))
            })
            .collect();
        let of = |name: &str| {
            let (array, index) = element(name)?;
            Some((array.to_string(), want_arrays.get(array)?.2.offset(index)?))
        };

        let mut address_space = self.nodes.address_space().write();
        let mut guard = self.tags.lock().unwrap();
        let tags = &mut *guard;
        let mut gone = HashSet::new();
        tags.arrays.retain(|name, old| {
            let same = want_arrays.get(name).is_some_and(|(b, w, shape)| *b == old.kind as u64 && *w == old.writable && shape.dims == old.shape.dims);
            if !same {
                gone.insert(name.clone());
            }
            same
        });
        tags.vars.retain(|name, old| {
            let same = want.get(name).is_some_and(|(b, w, _)| *b == old.builtin && *w == old.writable) && of(name) == old.of;
            let keep = same && old.of.as_ref().is_none_or(|(array, _)| !gone.contains(array));
            if !keep {
                gone.insert(name.clone());
            }
            keep
        });
        for name in &gone {
            address_space.delete(&id(name), true);
        }

        for (name, (builtin, writable, shape)) in want_arrays {
            if tags.arrays.contains_key(&name) {
                continue;
            }
            let Some(blank) = to_variant(builtin, &Value::Null) else { continue };
            let Some(kind) = blank.scalar_type_id() else { continue };
            let parent = folder(&mut address_space, &mut tags.folders, folder_of(&name));
            let browse = name.rsplit('.').next().unwrap_or(&name);
            variable(&mut address_space, &name, browse, builtin, writable, Some(&shape), &parent);
            let values = vec![blank; shape.count()];
            tags.arrays.insert(name, ArrayVar { kind, writable, shape, values, filled: false });
        }
        let mut changed = HashSet::new();
        for (name, (builtin, writable, value)) in want {
            if !tags.vars.contains_key(&name) {
                let of = element(&name).and_then(|(array, index)| Some((array.to_string(), tags.arrays.get(array)?.shape.offset(index)?)));
                let (parent, browse) = match &of {
                    Some((array, _)) => (id(array), name[array.len()..].to_string()),
                    None => {
                        let folder_name = folder_of(&name);
                        let browse = name[folder_name.len()..].trim_start_matches('.').to_string();
                        (folder(&mut address_space, &mut tags.folders, folder_name), browse)
                    }
                };
                variable(&mut address_space, &name, &browse, builtin, writable, None, &parent);
                tags.vars.insert(name.clone(), Var { builtin, writable, value: Variant::Empty, of });
            }
            tags.set(&name, value, &mut changed);
        }
        // Folders that hold nothing any more.
        let mut used = HashSet::new();
        for name in tags.vars.iter().filter(|(_, var)| var.of.is_none()).map(|(name, _)| name).chain(tags.arrays.keys()) {
            let mut path = folder_of(name);
            while !path.is_empty() && used.insert(path.to_string()) {
                path = folder_of(path);
            }
        }
        tags.folders.retain(|path| {
            let keep = used.contains(path);
            if !keep {
                address_space.delete(&id(&format!("/{path}")), true);
            }
            keep
        });
        gone.retain(|name| !tags.vars.contains_key(name) && !tags.arrays.contains_key(name));
        changed.extend(tags.arrays.keys().cloned());
        drop(guard);
        drop(address_space);
        self.tell(&gone, &changed);
    }

    fn tell(&self, gone: &HashSet<String>, changed: &HashSet<String>) {
        let subscriptions = self.handle.subscriptions();
        let ids: Vec<_> = gone.iter().map(|name| id(name)).collect();
        let missing = || DataValue::new_now_status(Variant::Empty, StatusCode::BadNodeIdUnknown);
        subscriptions.notify_data_change(ids.iter().map(|id| (missing(), id, AttributeId::Value)));
        notify(subscriptions, &self.tags, changed);
    }

    /// The latest values by name. A name that is not published is passed over.
    fn update(&self, values: &Value, running: bool) {
        let mut changed = HashSet::new();
        {
            let mut tags = self.tags.lock().unwrap();
            for (name, value) in values.as_object().into_iter().flatten() {
                tags.set(name, value, &mut changed);
            }
            if std::mem::replace(&mut tags.running, running) != running {
                changed.extend(tags.vars.keys().chain(tags.arrays.keys()).cloned());
            }
        }
        notify(self.handle.subscriptions(), &self.tags, &changed);
    }
}

/// Say who is connected, each time that changes.
async fn watch_clients(sessions: Sessions, on_clients: Box<dyn Fn(Vec<String>) + Send + Sync>) {
    let mut told = Vec::new();
    loop {
        tokio::time::sleep(Duration::from_millis(250)).await;
        let mut names = Vec::new();
        sessions.lock().unwrap().retain(|visitor| {
            let name = (visitor.name)();
            names.extend(name.clone());
            name.is_some()
        });
        if names != told {
            told.clone_from(&names);
            on_clients(names);
        }
    }
}

fn object(address_space: &mut AddressSpace, path: &str, name: &str, parent: &NodeId) {
    ObjectBuilder::new(&id(&format!("/{path}")), QualifiedName::new(NAMESPACE, name), name)
        .has_type_definition(ObjectTypeId::FolderType)
        .organized_by(parent.clone())
        .insert(address_space);
}

/// The folder at `path`, made with those above it.
fn folder(address_space: &mut AddressSpace, folders: &mut HashSet<String>, path: &str) -> NodeId {
    if !path.is_empty() && !folders.contains(path) {
        let above = folder_of(path);
        let parent = folder(address_space, folders, above);
        object(address_space, path, path[above.len()..].trim_start_matches('.'), &parent);
        folders.insert(path.into());
    }
    id(&format!("/{path}"))
}

fn variable(address_space: &mut AddressSpace, name: &str, browse: &str, builtin: u64, writable: bool, shape: Option<&Shape>, parent: &NodeId) {
    let access = if writable { AccessLevel::CURRENT_READ | AccessLevel::CURRENT_WRITE } else { AccessLevel::CURRENT_READ };
    let mut builder = VariableBuilder::new(&id(name), QualifiedName::new(NAMESPACE, browse), browse)
        .data_type(NodeId::new(0, builtin as u32))
        .has_type_definition(VariableTypeId::BaseDataVariableType)
        .value_rank(shape.map_or(-1, |shape| shape.dims.len() as i32))
        .access_level(access)
        .user_access_level(access)
        .minimum_sampling_interval(SAMPLING_MS)
        .component_of(parent.clone());
    if let Some(shape) = shape {
        builder = builder.array_dimensions(&shape.sizes.iter().map(|n| *n as u32).collect::<Vec<_>>());
    }
    builder.insert(address_space);
}

impl Page {
    pub(super) fn opcua_server_call(self: &Arc<Self>, call: &str, link: u64, generation: u64, options: &Value) -> Value {
        if call == "open" {
            let refuse = |why: String| json!({"error":why,"endpoint":""});
            let Some(port) = options["port"].as_u64().and_then(|n| u16::try_from(n).ok()).filter(|n| *n > 0) else {
                return refuse(format!("port {} is not a TCP port (1-65535)", options["port"]));
            };
            let network = options["network"] == true;
            let question = if network {
                format!("Let a SCADA or HMI on the network read and write the simulator's tags over OPC UA on port {port}?")
            } else {
                format!("Let programs on this computer read and write the simulator's tags over OPC UA on port {port}?")
            };
            let (to_page, to_page_too) = (Arc::downgrade(self), Arc::downgrade(self));
            let on_write = move |writes: Vec<Value>| {
                if let Some(page) = to_page.upgrade() {
                    page.emit("opcua-write", json!({"writes":writes,"link":link}));
                }
            };
            let on_clients = move |clients: Vec<String>| {
                if let Some(page) = to_page_too.upgrade() {
                    page.emit("opcua-clients", json!({"clients":clients,"link":link}));
                }
            };
            return self.open_client(|c| &c.servers, (link, generation), &question, || {
                Server::start(port, network, Box::new(on_write), Box::new(on_clients))
                    .map(|(server, endpoint)| (server, json!({"error":"","endpoint":endpoint})))
                    .map_err(refuse)
            });
        }
        let Some(server) = self.clients.servers.get(link) else { return error("not started") };
        match call {
            "define" => {
                server.define(list(&options["nodes"]), list(&options["arrays"]));
                error("")
            }
            "update" => {
                server.update(&options["values"], options["running"] == true);
                Value::Null
            }
            _ => error("Unknown OPC UA server call"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::call;
    use super::*;
    use crate::services::tests::{ALONE, PERSON};
    use std::{net::TcpListener, process::Command};

    fn free_port() -> u16 {
        TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port()
    }

    /// The next event of this kind, passing over others.
    fn event(rx: &mpsc::Receiver<Value>, name: &str) -> Value {
        loop {
            let event = rx.recv_timeout(Duration::from_secs(20)).unwrap_or_else(|_| panic!("no {name}"));
            if event[0] == name {
                return event[1].clone();
            }
        }
    }

    fn tags() -> Value {
        let node = |name: &str, builtin: u64, writable: bool, value: Value| json!({"name":name,"builtin":builtin,"writable":writable,"value":value});
        json!({"link":0,"nodes":[
            node("Run", 1, true, json!(false)), node("Main.Small", 2, true, json!(-5)), node("Main.Byte", 3, true, json!(200)),
            node("Main.Int", 4, true, json!(-300)), node("Main.Word", 5, true, json!(60000)), node("Main.Count", 6, true, json!(-70000)),
            node("Main.Total", 7, true, json!(4000000000u32)), node("Main.Speed", 10, true, json!(1.5)), node("Main.T1.Level", 11, true, json!(0.1)),
            node("Main.Name", 12, true, json!("belt")), node("Main.Eye", 1, false, json!(true)),
            node("Main.Lane[1]", 4, true, json!(0)), node("Main.Lane[2]", 4, true, json!(0)), node("Main.Lane[3]", 4, true, json!(0)),
        ],"arrays":[
            {"name":"Main.Lane","builtin":4,"writable":true,"dims":[{"lo":1,"hi":3}],"listed":true},
            {"name":"Main.Grid","builtin":6,"writable":true,"dims":[{"lo":0,"hi":1},{"lo":1,"hi":3}],"listed":false},
            {"name":"Main.Big","builtin":4,"writable":true,"dims":[{"lo":0,"hi":4999}],"listed":false},
        ]})
    }

    fn values() -> Value {
        let mut values = serde_json::Map::new();
        for i in 0..5000 {
            values.insert(format!("Main.Big[{i}]"), json!(i % 100));
        }
        for (i, name) in ["0,1", "0,2", "0,3", "1,1", "1,2", "1,3"].iter().enumerate() {
            values.insert(format!("Main.Grid[{name}]"), json!(i));
        }
        for i in 1..4 {
            values.insert(format!("Main.Lane[{i}]"), json!(i * 10));
        }
        values.into()
    }

    /// A page that serves the tags above, running.
    fn serving() -> (Arc<Page>, mpsc::Receiver<Value>, u16) {
        *PERSON.lock().unwrap() = (true, 0);
        let (page, rx) = Page::new("test");
        let port = free_port();
        let opened = call(&page, &rx, "opcuaServer", "open", json!({"link":0,"port":port,"network":false}));
        assert_eq!(opened, json!({"error":"","endpoint":format!("opc.tcp://127.0.0.1:{port}")}));
        assert_eq!(call(&page, &rx, "opcuaServer", "define", tags())["error"], "");
        call(&page, &rx, "opcuaServer", "update", json!({"link":0,"values":values(),"running":true}));
        (page, rx, port)
    }

    #[test]
    fn values_go_both_ways_between_our_client_and_our_server() {
        let _alone = ALONE.lock().unwrap_or_else(|e| e.into_inner());
        let (page, rx, port) = serving();
        let (plc, plc_rx) = Page::new("client");
        let ask = |name: &str, options: Value| call(&plc, &plc_rx, "opcua", name, options);
        let opened = ask("open", json!({"link":0,"endpoint":format!("opc.tcp://127.0.0.1:{port}")}));
        assert_eq!(opened, error(""));

        let tree = ask("browse", json!({"link":0,"roots":[{"path":["plc"]}]}));
        assert_eq!(tree["error"], "", "{tree}");
        let ids: HashMap<String, Value> = list(&tree["variables"])
            .iter()
            .map(|v| (list(&v["path"]).iter().map(|p| p.as_str().unwrap()).collect::<Vec<_>>().join("/"), v["nodeId"].clone()))
            .collect();
        assert_eq!(ids["PLC/Main/T1/Level"], "ns=1;s=Main.T1.Level");
        assert_eq!(ids["PLC/Main/Lane/[2]"], "ns=1;s=Main.Lane[2]");
        assert_eq!(ids.len(), 17);
        assert_eq!(event(&rx, "opcua-clients"), json!({"link":0,"clients":["Open Industry Project"]}));

        let about = ask("describe", json!({"link":0,"nodeIds":["ns=1;s=Main.Int","ns=1;s=Main.Eye","ns=1;s=Main.Grid"]}));
        assert_eq!(about["nodes"], json!([
            {"dataType":"ns=0;i=4","builtin":4,"access":3,"rank":-1,"dims":[]},
            {"dataType":"ns=0;i=1","builtin":1,"access":1,"rank":-1,"dims":[]},
            {"dataType":"ns=0;i=6","builtin":6,"access":3,"rank":2,"dims":[2,3]},
        ]));

        let sent = [
            ("Run", 1, json!(true)), ("Main.Small", 2, json!(-128)), ("Main.Byte", 3, json!(255)), ("Main.Int", 4, json!(-32768)),
            ("Main.Word", 5, json!(65535)), ("Main.Count", 6, json!(-2147483648i64)), ("Main.Total", 7, json!(4294967295u32)),
            ("Main.Speed", 10, json!(-2.25)), ("Main.T1.Level", 11, json!(0.1)), ("Main.Name", 12, json!("caf\u{e9}")),
        ];
        let writes: Vec<_> = sent.iter().map(|(name, builtin, value)| json!({"nodeId":format!("ns=1;s={name}"),"builtin":builtin,"value":value})).collect();
        let reads: Vec<_> = sent.iter().map(|(name, ..)| format!("ns=1;s={name}")).collect();
        let cycle = ask("exchange", json!({"link":0,"writes":writes,"reads":reads}));
        assert_eq!(cycle["error"], "", "{cycle}");
        assert!(list(&cycle["writes"]).iter().all(|s| s == "Good"), "{cycle}");
        for ((name, _, value), read) in sent.iter().zip(list(&cycle["reads"])) {
            assert_eq!(read, &json!({"value":value,"status":"Good"}), "{name}");
            assert_eq!(event(&rx, "opcua-write")["writes"], json!([{"name":name,"value":value}]));
        }

        // Elements by index, and what is refused.
        let cycle = ask("exchange", json!({"link":0,"writes":[
            {"nodeId":"ns=1;s=Main.Grid","builtin":6,"value":77,"indexRange":"1,2"},
            {"nodeId":"ns=1;s=Main.Lane","builtin":4,"value":5,"indexRange":"0"},
            {"nodeId":"ns=1;s=Main.Eye","builtin":1,"value":false},
            {"nodeId":"ns=1;s=Main.Int","builtin":6,"value":1},
            {"nodeId":"ns=1;s=Nothing","builtin":1,"value":true},
        ],"reads":[{"nodeId":"ns=1;s=Main.Grid","indexRange":"1,2"},{"nodeId":"ns=1;s=Main.Lane","indexRange":"0"},"ns=1;s=Main.Lane[1]",{"nodeId":"ns=1;s=Main.Lane","indexRange":"3"}]}));
        assert_eq!(cycle["writes"], json!(["Good","Good","BadNotWritable","BadTypeMismatch","BadNodeIdUnknown"]));
        assert_eq!(cycle["reads"], json!([
            {"value":77,"status":"Good"},{"value":5,"status":"Good"},{"value":5,"status":"Good"},{"value":null,"status":"BadIndexRangeNoData"},
        ]));
        assert_eq!(event(&rx, "opcua-write")["writes"], json!([{"name":"Main.Grid[1,3]","value":77}]));

        // A stopped program says so, and the link goes when the server does.
        call(&page, &rx, "opcuaServer", "update", json!({"link":0,"values":{},"running":false}));
        let cycle = ask("exchange", json!({"link":0,"writes":[{"nodeId":"ns=1;s=Run","builtin":1,"value":true}],"reads":["ns=1;s=Run"]}));
        assert_eq!((&cycle["writes"][0], &cycle["reads"][0]["status"]), (&json!("BadInvalidState"), &json!("BadOutOfService")));
        call(&page, &rx, "opcuaServer", "close", json!({"link":0}));
        assert_eq!(event(&plc_rx, "opcua-closed"), json!({"link":0,"why":"the connection to the PLC was lost"}));
        assert_eq!(ask("exchange", json!({"link":0,"writes":[],"reads":[]}))["error"], NOT_CONNECTED);
        let gone = ask("open", json!({"link":0,"endpoint":format!("opc.tcp://127.0.0.1:{port}")}));
        assert_eq!(gone["error"], format!("nothing answered at opc.tcp://127.0.0.1:{port}"));

        // The port is free at once, and the client comes back to it.
        let again = call(&page, &rx, "opcuaServer", "open", json!({"link":0,"port":port,"network":false}));
        assert_eq!(again["error"], "");
        assert_eq!(ask("open", json!({"link":0,"endpoint":format!("opc.tcp://127.0.0.1:{port}")}))["error"], "");
        page.close();
        plc.close();
    }

    #[test]
    fn a_taken_port_and_a_bad_one_are_said_plainly() {
        let _alone = ALONE.lock().unwrap_or_else(|e| e.into_inner());
        *PERSON.lock().unwrap() = (true, 0);
        let (page, rx) = Page::new("test");
        let taken = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = taken.local_addr().unwrap().port();
        let open = |port: Value| call(&page, &rx, "opcuaServer", "open", json!({"link":0,"port":port,"network":false}))["error"].clone();
        assert_eq!(open(json!(port)), format!("port {port} is already in use on this machine"));
        assert_eq!(open(json!(70000)), "port 70000 is not a TCP port (1-65535)");
        assert_eq!(call(&page, &rx, "opcuaServer", "define", tags())["error"], "not started");
    }

    /// asyncua is another OPC UA stack, in Python. Needs `pip install asyncua` and OIP_PYTHON.
    #[test]
    #[ignore = "needs asyncua"]
    fn an_independent_stack_agrees() {
        let _alone = ALONE.lock().unwrap_or_else(|e| e.into_inner());
        let python = std::env::var("OIP_PYTHON").unwrap_or("python".into());
        let peer = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/opcua_peer.py");

        let (page, rx, port) = serving();
        let mut visitor = Command::new(&python).args([peer, "visit", &port.to_string()]).spawn().unwrap();
        let wrote = event(&rx, "opcua-write");
        // The program answers the client's write through the editor.
        assert_eq!(wrote["writes"], json!([{"name":"Main.Int","value":-7}]));
        call(&page, &rx, "opcuaServer", "update", json!({"link":0,"values":{"Main.Count":123},"running":true}));
        assert_eq!(event(&rx, "opcua-write")["writes"][5], json!({"name":"Main.Grid[1,3]","value":15}));
        assert!(visitor.wait().unwrap().success());
        page.close();

        let port = free_port();
        let endpoint = format!("opc.tcp://127.0.0.1:{port}");
        let start = || Command::new(&python).args([peer, "serve", &port.to_string()]).spawn().unwrap();
        let (plc, rx) = Page::new("client");
        let ask = |name: &str, options: Value| call(&plc, &rx, "opcua", name, options);
        let connect = || {
            let end = Instant::now() + Duration::from_secs(20);
            loop {
                let opened = ask("open", json!({"link":1,"endpoint":endpoint}));
                if opened["error"] == "" {
                    return;
                }
                assert!(Instant::now() < end, "{opened}");
                thread::sleep(Duration::from_millis(100));
            }
        };
        let mut server = start();
        connect();
        let tree = ask("browse", json!({"link":1}));
        assert_eq!(tree["error"], "", "{tree}");
        let nodes = list(&tree["variables"]);
        assert_eq!(nodes.len(), 1510, "{}", tree["skipped"]);
        let node = |name: &str| nodes.iter().find(|v| v["path"] == json!(["Soft PLC", "Main", name])).unwrap_or_else(|| panic!("no {name}"))["nodeId"].clone();
        let names = ["Run", "Int", "Word", "Count", "Speed", "Level", "Name", "State", "Lane", "Eye"];
        let ids: Vec<_> = names.iter().map(|name| node(name)).collect();
        let about = ask("describe", json!({"link":1,"nodeIds":ids}));
        let kinds: Vec<_> = list(&about["nodes"]).iter().map(|n| (n["builtin"].as_u64().unwrap(), n["access"].as_u64().unwrap() & 3)).collect();
        // State is an enumeration of the server's own.
        assert_eq!(kinds, [(1, 3), (4, 3), (5, 3), (6, 3), (10, 3), (11, 3), (12, 3), (6, 3), (4, 3), (1, 1)]);
        let sent = [json!(true), json!(-32768), json!(65535), json!(-2147483648i64), json!(-2.25), json!(0.1), json!("caf\u{e9}"), json!(2)];
        let writes: Vec<_> = sent.iter().enumerate().map(|(i, value)| json!({"nodeId":ids[i],"builtin":kinds[i].0,"value":value})).collect();
        let cycle = ask("exchange", json!({"link":1,"writes":writes,"reads":ids[..8]}));
        assert!(list(&cycle["writes"]).iter().all(|s| s == "Good"), "{cycle}");
        assert_eq!(list(&cycle["reads"]).iter().map(|r| r["value"].clone()).collect::<Vec<_>>(), sent);
        let refused = ask("exchange", json!({"link":1,"writes":[{"nodeId":ids[9],"builtin":1,"value":true}],"reads":[]}));
        assert_ne!(refused["writes"][0], "Good");

        // The PLC goes away and comes back.
        server.kill().unwrap();
        server.wait().unwrap();
        assert_eq!(event(&rx, "opcua-closed")["link"], 1);
        let mut server = start();
        connect();
        assert_eq!(ask("exchange", json!({"link":1,"writes":[],"reads":[ids[1]]}))["reads"][0], json!({"value":-300,"status":"Good"}));
        plc.close();
        server.kill().unwrap();
        server.wait().unwrap();
    }
}
