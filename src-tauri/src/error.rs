use std::fmt;

/// `Build` is something the user can act on and is shown as is.
#[derive(Debug, Clone)]
pub enum Error {
    Build(String),
    Gh { status: u16, detail: String, url: String },
    Cancelled,
    /// The files belong to several games: (title id, name)
    Ambiguous(Vec<(String, String)>),
}
pub type Res<T> = Result<T, Error>;

impl Error {
    pub fn build(m: impl Into<String>) -> Self { Error::Build(m.into()) }
    pub fn gh(status: u16, detail: impl Into<String>, url: impl Into<String>) -> Self { Error::Gh { status, detail: detail.into(), url: url.into() } }
    pub fn net(detail: impl Into<String>) -> Self { Error::gh(0, detail, "") }
    pub fn is_cancelled(&self) -> bool { matches!(self, Error::Cancelled) }
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Build(m) => write!(f, "{m}"),
            Error::Gh { status: 0, detail, .. } => write!(f, "{detail}"),
            Error::Gh { status, detail, .. } => write!(f, "GitHub {status}: {detail}"),
            Error::Cancelled => write!(f, "Stopped"),
            Error::Ambiguous(v) => write!(f, "These files belong to several games: {}. Choose one.", v.iter().map(|(i, n)| if n.is_empty() { i.clone() } else { format!("{i} ({n})") }).collect::<Vec<_>>().join(", ")),
        }
    }
}
impl std::error::Error for Error {}
impl From<std::io::Error> for Error { fn from(e: std::io::Error) -> Self { Error::Build(format!("File error: {e}")) } }
impl From<reqwest::Error> for Error { fn from(e: reqwest::Error) -> Self { Error::net(format!("Network problem talking to GitHub: {e}")) } }
impl From<serde_json::Error> for Error { fn from(e: serde_json::Error) -> Self { Error::net(format!("Unexpected answer from GitHub: {e}")) } }
