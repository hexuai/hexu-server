//! Import-free v1 guest process for a packaged daemon without a JS engine.
//! The parent owns settings, validates replies and enforces the wall deadline.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::io::{self, BufRead, Read, Write};
use wasmi::{
    Config, EnforcedLimits, Engine, Linker, Memory, Module, Store, StoreLimits, StoreLimitsBuilder,
    TypedFunc,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const MESSAGE: usize = 512 * 1024;
const FRAME: u64 = 2 * 1024 * 1024;

struct Guest {
    store: Store<StoreLimits>,
    memory: Memory,
    input: TypedFunc<(), i32>,
    eval: TypedFunc<i32, i64>,
    shutdown: Option<TypedFunc<(), ()>>,
}

impl Guest {
    fn load(bytes: &[u8]) -> Result<Self> {
        if bytes.len() > 512 * 1024 {
            return Err("oversized module".into());
        }
        let mut config = Config::default();
        config
            .consume_fuel(true)
            .allow_start_fn(false)
            .wasm_multi_memory(false)
            .enforced_limits(EnforcedLimits::strict());
        let engine = Engine::new(&config);
        let module = Module::new(&engine, bytes)?;
        if module.imports().next().is_some() {
            return Err("native guest must be import-free".into());
        }
        let limits = StoreLimitsBuilder::new()
            .instances(1)
            .memories(1)
            .memory_size(16 * 1024 * 1024)
            .tables(1)
            .table_elements(4096)
            .trap_on_grow_failure(true)
            .build();
        let mut store = Store::new(&engine, limits);
        store.limiter(|limit| limit);
        let instance = Linker::new(&engine).instantiate_and_start(&mut store, &module)?;
        let shutdown = instance
            .get_export(&store, "hexu_server_shutdown")
            .map(|_| instance.get_typed_func(&store, "hexu_server_shutdown"))
            .transpose()?;
        Ok(Self {
            memory: instance
                .get_memory(&store, "memory")
                .ok_or("missing memory")?,
            input: instance.get_typed_func(&store, "hexu_input_v1")?,
            eval: instance.get_typed_func(&store, "hexu_eval_v1")?,
            shutdown,
            store,
        })
    }

    fn call(&mut self, request: &Value) -> Result<Value> {
        if request.is_null() {
            self.store.set_fuel(20_000_000)?;
            if let Some(shutdown) = self.shutdown {
                shutdown.call(&mut self.store, ())?;
            }
            return Ok(json!({}));
        }
        let bytes = request.as_str().ok_or("invalid request")?.as_bytes();
        if bytes.len() > MESSAGE {
            return Err("oversized request".into());
        }
        // Large JSON strings and Unicode searches need fuel proportional to wire size.
        self.store
            .set_fuel(20_000_000 + bytes.len() as u64 * 1024)?;
        let ptr = self.input.call(&mut self.store, ())? as u32 as usize;
        self.memory.write(&mut self.store, ptr, bytes)?;
        let packed = self.eval.call(&mut self.store, bytes.len() as i32)? as u64;
        let size = packed as u32 as usize;
        if !(1..=MESSAGE).contains(&size) {
            return Err("invalid response size".into());
        }
        let response = self
            .memory
            .data(&self.store)
            .get((packed >> 32) as usize..)
            .and_then(|tail| tail.get(..size))
            .ok_or("invalid response pointer")?;
        Ok(json!({"response":std::str::from_utf8(response)?}))
    }
}

fn exchange(guest: &mut Option<Guest>, line: &[u8]) -> Result<Value> {
    let message: Value = serde_json::from_slice(line)?;
    if let Some(module) = message["module"].as_str() {
        *guest = Some(Guest::load(&STANDARD.decode(module)?)?);
    }
    guest
        .as_mut()
        .ok_or("missing module")?
        .call(&message["request"])
}

fn main() -> Result<()> {
    let mut guest = None;
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = input
            .by_ref()
            .take(FRAME + 1)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            return Ok(());
        }
        if n as u64 > FRAME {
            return Err("oversized frame".into());
        }
        let reply = exchange(&mut guest, &line).unwrap_or_else(|e| json!({"error":e.to_string()}));
        writeln!(output, "{reply}")?;
        output.flush()?;
    }
}
