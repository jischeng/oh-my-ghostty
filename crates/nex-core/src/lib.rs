//! Rex NSH's core, shared by the server (`nexd`) and the app:
//!
//! - [`proto`]: the wire protocol;
//! - [`emu`]: terminal emulation on libghostty-vt, and snapshots that
//!   rebuild a terminal exactly in another process;
//! - [`osc`]: the side channel of directory, prompt, notification,
//!   progress and program status reports;
//! - [`status`]: the records a program reports with OSC 7501, and the pane's
//!   derived activity and brief;
//! - [`layout`]: split layouts;
//! - [`server`]: sessions, tabs, panes and their programs;
//! - [`shells`]: WSL distributions as shells, and splitting a typed
//!   command line;
//! - [`client`]: a connection to a server, and finding or starting one.

pub mod agents;
pub mod client;
pub mod emu;
pub mod layout;
pub mod osc;
pub mod paths;
pub mod proto;
#[cfg(unix)]
pub mod remote;
pub mod rexid;
pub mod server;
pub mod shells;
pub mod status;
