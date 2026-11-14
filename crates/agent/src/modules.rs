//! Immutable, parent-read source bundles. The worker loader never opens a path.
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Component, Path};

use anyhow::{Context, Result, bail, ensure};
use rquickjs::loader::{ImportAttributes, Loader, Resolver};
use rquickjs::{Ctx, Module, module::Declared};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const MODULE_LIMIT: usize = 128 * 1024;
pub const BUNDLE_LIMIT: usize = 512 * 1024;
const MODULE_COUNT: usize = 128;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub code: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bundle {
    pub sources: BTreeMap<String, Source>,
    #[serde(default)]
    pub aliases: BTreeMap<String, String>,
    #[serde(default)]
    pub revisions: BTreeMap<String, String>,
    #[serde(default)]
    pub assets: BTreeMap<String, BTreeMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModuleInfo {
    pub name: String,
    pub sha256: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModuleRef {
    pub name: String,
    pub sha256: String,
}

impl Default for Bundle {
    fn default() -> Self {
        let manifest: serde_json::Value =
            serde_json::from_str(crate::embedded::read("modules.json").expect("embedded manifest"))
                .expect("embedded manifest JSON");
        let mut bundle = Self {
            sources: BTreeMap::new(),
            aliases: BTreeMap::new(),
            revisions: BTreeMap::from([("@gui-use".into(), crate::embedded::revision())]),
            assets: BTreeMap::from([(
                "@gui-use".into(),
                crate::embedded::ASSETS
                    .iter()
                    .map(|(k, v)| ((*k).into(), (*v).into()))
                    .collect(),
            )]),
        };
        for &(path, code) in crate::embedded::ASSETS {
            if !path.starts_with("tests/") && (path.ends_with(".js") || path.ends_with(".mjs")) {
                let description = manifest["modules"].as_object().and_then(|entries| entries.values().find(|entry| entry["path"] == path)).and_then(|entry| entry["description"].as_str()).unwrap_or("Embedded PTC JavaScript module; use ptc.assets('@gui-use') and ptc.asset('@gui-use', path) for pinned documentation and source.");
                bundle.sources.insert(
                    format!("@gui-use/{path}"),
                    Source {
                        code: code.into(),
                        description: description.into(),
                    },
                );
            }
        }
        // Alias metadata is data in the repository; adding source files needs no Rust registry edit.
        let aliases: BTreeMap<String, String> =
            serde_json::from_str(crate::embedded::read("aliases.json").expect("embedded aliases"))
                .expect("embedded aliases JSON");
        bundle.aliases = aliases;
        bundle
    }
}

impl Bundle {
    /// A manifest explicitly lists every allowed source; no directory crawling or npm lookup.
    pub fn load(directory: Option<&Path>) -> Result<Self> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Manifest {
            modules: BTreeMap<String, Entry>,
        }
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Entry {
            path: String,
            description: String,
        }
        let mut bundle = Self::default();
        if let Some(root) = directory {
            let meta = std::fs::symlink_metadata(root)?;
            ensure!(
                meta.is_dir() && !meta.file_type().is_symlink(),
                "Module directory must be a real directory"
            );
            let root = root.canonicalize()?;
            let manifest: Manifest =
                serde_json::from_str(&read_source(&root, Path::new("modules.json"), 32 * 1024)?)
                    .context("Invalid modules.json")?;
            ensure!(
                manifest.modules.len() <= MODULE_COUNT - bundle.sources.len(),
                "Too many modules"
            );
            for (name, entry) in manifest.modules {
                ensure!(
                    name.starts_with("@local/") && valid_name(&name),
                    "Local module names must be @local/...js or @local/...mjs"
                );
                let path = Path::new(&entry.path);
                ensure!(
                    matches!(
                        path.extension().and_then(|x| x.to_str()),
                        Some("js" | "mjs")
                    ),
                    "Module source must be JavaScript"
                );
                let code = read_source(&root, path, MODULE_LIMIT)?;
                bundle.sources.insert(
                    name,
                    Source {
                        code,
                        description: entry.description,
                    },
                );
                bundle.validate()?;
            }
        }
        bundle.validate()?;
        Ok(bundle)
    }

    pub fn validate(&self) -> Result<()> {
        ensure!(self.sources.len() <= MODULE_COUNT, "Too many modules");
        let mut bytes = 0;
        for (name, source) in &self.sources {
            ensure!(valid_name(name), "Invalid module name");
            ensure!(
                source.code.len() <= MODULE_LIMIT && source.description.len() <= 8192,
                "Module exceeds source/description limit"
            );
            bytes += name.len() + source.code.len() + source.description.len();
        }
        bytes += self
            .assets
            .iter()
            .map(|(name, files)| {
                name.len()
                    + files
                        .iter()
                        .map(|(path, text)| path.len() + text.len())
                        .sum::<usize>()
            })
            .sum::<usize>();
        ensure!(
            self.aliases.len() <= 256
                && self
                    .aliases
                    .iter()
                    .all(|(name, target)| name.len() <= 256 && self.sources.contains_key(target)),
            "Invalid module aliases"
        );
        ensure!(bytes <= BUNDLE_LIMIT, "Module bundle exceeds 512 KiB");
        Ok(())
    }

    pub fn id(&self) -> String {
        hash(&serde_json::to_vec(self).expect("serializable bundle"))
    }

    pub fn catalog(&self) -> Vec<ModuleInfo> {
        self.sources
            .iter()
            .map(|(name, source)| ModuleInfo {
                name: name.clone(),
                sha256: hash(source.code.as_bytes()),
                description: source.description.clone(),
            })
            .collect()
    }

    pub fn resolve(&self, base: &str, name: &str) -> Result<String> {
        let canonical = if name.starts_with("./") || name.starts_with("../") {
            ensure!(
                valid_name(base),
                "Relative imports require a registered module parent"
            );
            let mut parts: Vec<_> = base.split('/').collect();
            parts.pop();
            for part in name.split('/') {
                match part {
                    "." => (),
                    ".." => {
                        ensure!(
                            parts.len() > if base.starts_with("@user/") { 2 } else { 1 },
                            "Module import escapes its namespace/package"
                        );
                        parts.pop();
                    }
                    "" => bail!("Invalid module import"),
                    part => parts.push(part),
                }
            }
            parts.join("/")
        } else {
            if self.sources.contains_key(name) {
                name.to_owned()
            } else {
                self.aliases
                    .get(name)
                    .cloned()
                    .unwrap_or_else(|| name.to_owned())
            }
        };
        ensure!(
            valid_name(&canonical) && self.sources.contains_key(&canonical),
            "Module is not registered: {name}"
        );
        Ok(canonical)
    }
}

fn valid_name(name: &str) -> bool {
    (name.starts_with("@gui-use/") || name.starts_with("@local/") || name.starts_with("@user/"))
        && name.len() <= 256
        && (name.ends_with(".js") || name.ends_with(".mjs"))
        && name.split('/').skip(1).all(|p| {
            !p.is_empty()
                && p != "."
                && p != ".."
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        })
}

pub fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn read_source(root: &Path, relative: &Path, limit: usize) -> Result<String> {
    ensure!(!relative.as_os_str().is_empty(), "Empty module path");
    let mut path = root.to_path_buf();
    for part in relative.components() {
        let Component::Normal(part) = part else {
            bail!("Module paths must stay beneath the module directory")
        };
        path.push(part);
        ensure!(
            !std::fs::symlink_metadata(&path)?.file_type().is_symlink(),
            "Module paths cannot contain symlinks"
        );
    }
    ensure!(
        std::fs::metadata(&path)?.is_file() && path.canonicalize()?.starts_with(root),
        "Module source must be a regular file within the module directory"
    );
    let mut text = String::new();
    std::fs::File::open(&path)?
        .take((limit + 1) as u64)
        .read_to_string(&mut text)?;
    ensure!(text.len() <= limit, "Module file exceeds size limit");
    Ok(text)
}

#[derive(Clone)]
pub struct MemoryResolver(pub Bundle);
impl Resolver for MemoryResolver {
    fn resolve<'js>(
        &mut self,
        _ctx: &Ctx<'js>,
        base: &str,
        name: &str,
        attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<String> {
        if attributes.is_some() {
            return Err(rquickjs::Error::new_resolving_message(
                base,
                name,
                "Import attributes are not supported",
            ));
        }
        self.0
            .resolve(base, name)
            .map_err(|e| rquickjs::Error::new_resolving_message(base, name, e.to_string()))
    }
}

pub struct MemoryLoader {
    pub bundle: Bundle,
    pub loaded: std::rc::Rc<std::cell::RefCell<Vec<String>>>,
}
impl Loader for MemoryLoader {
    fn load<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<Module<'js, Declared>> {
        let source = self.bundle.sources.get(name).ok_or_else(|| {
            rquickjs::Error::new_loading_message(name, "Module is not registered")
        })?;
        self.loaded.borrow_mut().push(name.to_owned());
        Module::declare(ctx.clone(), name, source.code.as_bytes())
    }
}
