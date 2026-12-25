// reqwest's rustls-tls-webpki-roots feature selects ring. No native trust store.
pub fn http() -> reqwest::ClientBuilder {
  reqwest::Client::builder()
    .use_rustls_tls()
    .tls_built_in_webpki_certs(true)
    .http1_only()
    .no_proxy()
    .redirect(reqwest::redirect::Policy::none())
}
