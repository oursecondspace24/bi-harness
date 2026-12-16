//! Subprocess environment sanitization mirroring `bi_harness.core.env`.

use std::collections::HashMap;

pub const STRIPPED_SUBPROCESS_ENV: &[&str] = &[
    "BIH_AUTH_TOKEN",
    "BIH_LLM_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "AZURE_OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENROUTER_API_KEY",
    "DASHSCOPE_API_KEY",
];

/// Return a copy of current process environment with BI Harness & LLM credentials stripped.
pub fn sanitized_subprocess_env(extra: Option<&HashMap<String, String>>) -> HashMap<String, String> {
    let mut env: HashMap<String, String> = std::env::vars()
        .filter(|(k, _)| !STRIPPED_SUBPROCESS_ENV.contains(&k.as_str()))
        .collect();
    if let Some(overrides) = extra {
        for (k, v) in overrides {
            env.insert(k.clone(), v.clone());
        }
    }
    env
}
