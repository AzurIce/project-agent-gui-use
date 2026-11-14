//! Repository PTC sources, documentation, examples and tests, with no runtime checkout dependency.
use anyhow::{Context, Result};
use serde_json::{Value, json};
include!(concat!(env!("OUT_DIR"), "/ptc_assets.rs"));

pub fn read(path: &str) -> Result<&'static str> {
    ASSETS
        .iter()
        .find(|(name, _)| *name == path)
        .map(|(_, text)| *text)
        .context("Unknown embedded PTC asset")
}

pub fn catalog() -> Value {
    json!(ASSETS.iter().map(|(path, text)| json!({"path":path,"bytes":text.len(),"sha256":crate::modules::hash(text.as_bytes())})).collect::<Vec<_>>())
}

pub fn revision() -> String {
    crate::modules::hash(&serde_json::to_vec(ASSETS).expect("embedded assets"))
}
