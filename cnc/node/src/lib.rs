//! The lathe's node: `mw-posix-node` (middleware's Linux payload host) with
//! the lathe's machine models registered as named drivers.
//!
//! middleware's own binary supplies no machine model: the binary that
//! embeds the node does, by name, and `MW_POSIX_NODE_DRIVER=<name>` selects
//! it (`mw_posix_node::app::main_with_drivers`). This crate registers one:
//!
//! | name | driver | moves |
//! |------|--------|-------|
//! | `sim` | [`cnc_sim::SimDriver`], the simulated PC Turn 50 | nothing: software only |
//!
//! `none` and `kd240` (the board's inputs, read only) stay middleware's.
//! There is no driver with outputs to a real machine here.
#![forbid(unsafe_code)]

use cnc_model::PhysicalConfig;
use cnc_sim::{SimConfig, SimDriver};
use mw_posix_node::driver::{Driver, NamedDrivers};

/// The simulated lathe's driver name (`MW_POSIX_NODE_DRIVER=sim`).
pub const SIM: &str = "sim";

/// The simulated PC Turn 50.
pub fn sim() -> Box<dyn Driver> {
    Box::new(SimDriver::new(SimConfig::pc_turn_50()))
}

/// The drivers this binary adds to the node's own.
pub const DRIVERS: NamedDrivers<'static> = &[(SIM, sim)];

/// The physical payload's channel binding for the PC Turn 50's I/O map, one
/// `channel=driver:point` spec per channel, as `mwctl bind` takes them.
pub fn binding_specs() -> Vec<String> {
    PhysicalConfig::pc_turn_50().io.binding_specs()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The sim driver is registered under the name the docs and the
    /// justfile use.
    #[test]
    fn sim_is_registered_once_by_name() {
        let named: Vec<_> = DRIVERS.iter().filter(|(n, _)| *n == SIM).collect();
        assert_eq!(named.len(), 1);
        assert_eq!((named[0].1)().name(), "sim");
    }

    /// Every channel of the binding names a point the sim driver has, so a
    /// node started with `sim` resolves the whole binding.
    #[test]
    fn the_binding_resolves_against_the_sim_driver() {
        let driver = sim();
        let points: Vec<&str> = driver.points().iter().map(|p| p.name.as_str()).collect();
        let specs = binding_specs();
        assert_eq!(specs.len(), 11);
        for spec in &specs {
            let (channel, target) = spec.split_once('=').expect("channel=target");
            assert!(!channel.is_empty());
            let point = target.strip_prefix("driver:").expect("a driver point");
            assert!(
                points.contains(&point),
                "{spec}: no such point in {points:?}"
            );
        }
    }

    /// The binding is the one kd240/BRINGUP.md step 3 spells out.
    #[test]
    fn the_binding_is_the_documented_one() {
        assert_eq!(
            binding_specs().join(" "),
            "x_pos=driver:x_pos z_pos=driver:z_pos x_home=driver:x_home z_home=driver:z_home \
             spindle_rpm=driver:spindle_rpm spindle_actual=driver:spindle_actual \
             turret_station=driver:turret_station turret_ready=driver:turret_ready \
             estop=driver:estop motion=driver:motion queue=driver:motion"
        );
    }
}
