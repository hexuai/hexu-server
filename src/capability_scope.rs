use std::{collections::BTreeMap, fs, io, path::Path};

pub(crate) const CONFIG_ENV: &str = "HEXU_CAPABILITY_SCOPE_CONFIG";

pub(crate) struct CapabilityScope {
    default_allow: bool,
    overrides: BTreeMap<String, bool>,
}

impl CapabilityScope {
    pub(crate) fn load(path: &Path) -> io::Result<Self> {
        Self::parse(&fs::read(path)?)
    }

    fn parse(bytes: &[u8]) -> io::Result<Self> {
        let invalid = |message| io::Error::new(io::ErrorKind::InvalidData, message);
        let value: serde_json::Value =
            serde_json::from_slice(bytes).map_err(|_| invalid("invalid scope JSON"))?;
        let root = value
            .as_object()
            .ok_or_else(|| invalid("expected scope object"))?;
        if root.len() != 2 {
            return Err(invalid("expected defaultAllow and capabilities"));
        }
        let default_allow = root
            .get("defaultAllow")
            .and_then(|value| value.as_bool())
            .ok_or_else(|| invalid("expected a boolean defaultAllow"))?;
        let entries = root
            .get("capabilities")
            .and_then(|value| value.as_object())
            .ok_or_else(|| invalid("expected a capabilities object"))?;

        let mut overrides = BTreeMap::new();
        for (name, decision) in entries {
            if name.is_empty()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
            {
                return Err(invalid("invalid capability name"));
            }
            overrides.insert(
                name.clone(),
                decision
                    .as_bool()
                    .ok_or_else(|| invalid("expected a boolean capability decision"))?,
            );
        }
        Ok(Self {
            default_allow,
            overrides,
        })
    }

    pub(crate) fn allows(&self, capability: &str) -> bool {
        self.overrides
            .get(capability)
            .copied()
            .unwrap_or(self.default_allow)
    }

    pub(crate) fn requires_enforcement(&self) -> bool {
        !self.default_allow || self.overrides.keys().any(|name| !self.allows(name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_overrides_take_precedence_over_default() {
        let allow = CapabilityScope::parse(
            br#"{"defaultAllow":true,"capabilities":{"files.write":false}}"#,
        )
        .unwrap();
        assert!(!allow.allows("files.write"));
        assert!(allow.allows("files.write.preview"));
        assert!(allow.requires_enforcement());

        let deny =
            CapabilityScope::parse(br#"{"defaultAllow":false,"capabilities":{"files.read":true}}"#)
                .unwrap();
        assert!(deny.allows("files.read"));
        assert!(!deny.allows("files.write"));
        assert!(deny.requires_enforcement());

        let open = CapabilityScope::parse(br#"{"defaultAllow":true,"capabilities":{}}"#).unwrap();
        assert!(!open.requires_enforcement());
    }

    #[test]
    fn malformed_rules_fail_validation() {
        for config in [
            "{}",
            r#"{"defaultAllow":"true","capabilities":{}}"#,
            r#"{"defaultAllow":true,"capabilities":{"files.read":"deny"}}"#,
            r#"{"defaultAllow":true,"capabilities":{"files.*":false}}"#,
            r#"{"defaultAllow":true,"capabilities":{},"extra":true}"#,
        ] {
            assert_eq!(
                CapabilityScope::parse(config.as_bytes())
                    .err()
                    .unwrap()
                    .kind(),
                io::ErrorKind::InvalidData
            );
        }
    }
}
