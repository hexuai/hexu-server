//! Trusted startup plugins for one running gateway. No guest discovery here.
use hexu_origin::{PUBLIC_ORIGIN, PublicOrigin};
use hexu_origin_plugin::GatewayOrigin;
use hexu_plugin_api::{
    host::{Catalog, Context, Exports, Plugin},
    registry::{Deployment, Registry},
};
use std::io;

struct Gateway;

impl Plugin for Gateway {
    fn id(&self) -> &'static str {
        "gateway"
    }

    fn mount(&self, context: Context<'_>) -> io::Result<Exports> {
        // Require a hard edge even if the profile accidentally marks it optional.
        context.require(PUBLIC_ORIGIN)?;
        Ok(Exports::default())
    }
}

pub struct Plugins(Registry<Exports>);

impl Plugins {
    pub fn start() -> io::Result<Self> {
        let profile = serde_json::from_str(include_str!("gateway-plugins.json"))?;
        Self::mount(profile)
    }

    fn mount(profile: Deployment) -> io::Result<Self> {
        let mut catalog = Catalog::default();
        catalog.register(GatewayOrigin)?;
        catalog.register(Gateway)?;
        catalog
            .start(profile)
            .map(Self)
            .map_err(|error| io::Error::other(format!("gateway plugin startup failed: {error:?}")))
    }

    pub fn origin(&self) -> io::Result<&dyn PublicOrigin> {
        self.0
            .lookup("gateway", PUBLIC_ORIGIN)
            .ok_or_else(|| io::Error::other("gateway.public-origin v1 is unavailable"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hexu_plugin_api::lifecycle::Blocker;

    #[test]
    fn gateway_holds_its_required_origin_provider() {
        let mut plugins = Plugins::start().unwrap();
        assert_eq!(plugins.0.blockers("gateway"), [Blocker::Pinned]);
        assert_eq!(
            plugins.0.blockers("origin"),
            [Blocker::RequiredBy("gateway")]
        );
        assert!(!plugins.0.unload("origin"));
        assert!(plugins.origin().unwrap().parse("http://[::1]").is_some());
    }

    #[test]
    fn origin_must_be_present_compatible_and_required() {
        let profile =
            || serde_json::from_str::<Deployment>(include_str!("gateway-plugins.json")).unwrap();
        let mut missing = profile();
        missing.instances.retain(|i| i.id != "origin");
        assert!(Plugins::mount(missing).is_err());
        for optional in [true, false] {
            let mut invalid = profile();
            let gateway = invalid
                .instances
                .iter_mut()
                .find(|i| i.id == "gateway")
                .unwrap();
            let need = gateway.needs.get_mut("gateway.public-origin").unwrap();
            if optional {
                need.optional = true;
            } else {
                need.version = 2.try_into().unwrap();
            }
            assert!(Plugins::mount(invalid).is_err());
        }
    }
}
