//! Strict, sequential fixture RPCs. No host connection or fallback to a real device.
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Fixture {
    #[serde(default)]
    pub calls: Vec<ExpectedCall>,
    #[serde(skip)]
    position: usize,
    #[serde(skip)]
    failed: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExpectedCall {
    pub method: String,
    pub params: Value,
    pub result: Option<Value>,
    pub error: Option<Value>,
}

impl Fixture {
    pub fn parse(text: &str) -> Result<Self> {
        let fixture: Self = serde_json::from_str(text)?;
        for call in &fixture.calls {
            ensure!(call.params.is_object(), "Fixture params must be an object");
            // A null result is valid; omitted results are interpreted as JSON null.
            ensure!(
                call.error.is_none() || call.result.is_none(),
                "Fixture cannot contain both result and error"
            );
        }
        Ok(fixture)
    }

    pub fn call(&mut self, method: &str, params: &Value) -> Result<Value> {
        let Some(expected) = self.calls.get(self.position) else {
            self.failed = true;
            anyhow::bail!(
                "Unexpected offline RPC at call {}: {method}",
                self.position + 1
            );
        };
        if expected.method != method || expected.params != *params {
            self.failed = true;
            anyhow::bail!(
                "Offline RPC mismatch at call {}: expected {} {}, got {method} {params}",
                self.position + 1,
                expected.method,
                expected.params
            );
        }
        self.position += 1;
        Ok(match &expected.error {
            Some(error) => json!({"error":error}),
            None => json!({"result":expected.result}),
        })
    }

    pub fn verify(&self) -> Result<()> {
        ensure!(
            !self.failed,
            "Offline fixture had an unexpected or mismatched RPC, even if JavaScript caught it"
        );
        ensure!(
            self.position == self.calls.len(),
            "Offline fixture has {} unconsumed RPCs",
            self.calls.len() - self.position
        );
        Ok(())
    }
}
