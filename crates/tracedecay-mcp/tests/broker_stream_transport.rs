use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tracedecay_daemon_protocol::{BrokerListener, DaemonEndpoint, default_loopback_endpoint};
use tracedecay_mcp::{BrokerStreamTransport, McpTransport};

#[tokio::test]
async fn tcp_broker_transport_preserves_bidirectional_line_framing() {
    let (listener, endpoint) = BrokerListener::bind(&default_loopback_endpoint())
        .await
        .expect("bind loopback listener");
    #[cfg(not(unix))]
    let DaemonEndpoint::Loopback(address) = endpoint;
    #[cfg(unix)]
    let DaemonEndpoint::Loopback(address) = endpoint else {
        panic!("loopback bind returned {endpoint}");
    };
    let mut client = tokio::net::TcpStream::connect(address)
        .await
        .expect("connect loopback client");
    let server = listener.accept().await.expect("accept loopback client");
    let mut transport = BrokerStreamTransport::new(server);

    client
        .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n")
        .await
        .expect("write request line");
    assert_eq!(
        transport.read_line().await.expect("read request line"),
        Some("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}".to_owned())
    );

    transport
        .write_line("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n")
        .await
        .expect("write response line");
    transport.flush().await.expect("flush response line");

    let mut response = String::new();
    BufReader::new(client)
        .read_line(&mut response)
        .await
        .expect("read response line");
    assert_eq!(response, "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n");
}

#[cfg(unix)]
mod transport_lifecycle {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tracedecay_daemon_protocol::BrokerStream;
    use tracedecay_mcp::BrokerStreamTransport;

    fn close_client_socket(
        reader: tokio::net::unix::OwnedReadHalf,
        writer: tokio::net::unix::OwnedWriteHalf,
    ) {
        let shutdown = reader
            .reunite(writer)
            .expect("client socket halves")
            .into_std()
            .expect("client socket")
            .shutdown(std::net::Shutdown::Both);
        if let Err(error) = shutdown {
            assert_eq!(
                error.kind(),
                std::io::ErrorKind::NotConnected,
                "shut down client socket"
            );
        }
    }

    #[tokio::test]
    async fn receive_waits_for_full_close_after_request_half_close() {
        let (server, client) = tokio::net::UnixStream::pair().expect("UnixStream pair");
        let mut transport = BrokerStreamTransport::new(BrokerStream::Unix(server));
        let (client_reader, mut client_writer) = client.into_split();

        client_writer
            .write_all(
                br#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"tracedecay_files","arguments":{}}}
            "#,
            )
            .await
            .expect("request");
        client_writer.flush().await.expect("flush request");
        assert!(
            BrokerStreamTransport::receive(&mut transport)
                .await
                .is_some(),
            "the transport must accept the request"
        );
        client_writer
            .shutdown()
            .await
            .expect("half-close client request side");
        let mut receive = Box::pin(BrokerStreamTransport::receive(&mut transport));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(250), &mut receive)
                .await
                .is_err(),
            "receive must not treat request-half close as full peer loss while a response is owed"
        );

        close_client_socket(client_reader, client_writer);
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(1), &mut receive)
                .await
                .expect("receive must finish after full peer close")
                .is_none()
        );
    }

    #[tokio::test]
    async fn receive_closes_after_half_close_once_accepted_requests_settle() {
        let (server, client) = tokio::net::UnixStream::pair().expect("UnixStream pair");
        let mut transport = BrokerStreamTransport::new(BrokerStream::Unix(server));
        let (_client_reader, mut client_writer) = client.into_split();

        client_writer
            .write_all(
                br#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"tracedecay_files","arguments":{}}}
            "#,
            )
            .await
            .expect("request");
        client_writer.flush().await.expect("flush request");
        assert!(
            BrokerStreamTransport::receive(&mut transport)
                .await
                .is_some(),
            "the transport must accept the request"
        );
        let response = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0",
            "id": 4,
            "result": {"content": [{"type": "text", "text": "settled"}]}
        }))
        .expect("typed response");
        BrokerStreamTransport::send(&transport, response)
            .await
            .expect("response write");

        client_writer
            .shutdown()
            .await
            .expect("half-close client request side");
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_secs(2),
                BrokerStreamTransport::receive(&mut transport),
            )
            .await
            .expect("settled connection receive must complete")
            .is_none(),
            "a settled half-closed connection carries no further messages"
        );
    }

    #[tokio::test]
    async fn receive_closes_a_request_less_connection_on_half_close() {
        let (server, client) = tokio::net::UnixStream::pair().expect("UnixStream pair");
        let mut transport = BrokerStreamTransport::new(BrokerStream::Unix(server));
        let (client_reader, mut client_writer) = client.into_split();

        client_writer
            .write_all(br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
            .await
            .expect("notification");
        client_writer
            .shutdown()
            .await
            .expect("half-close client request side");
        assert!(
            BrokerStreamTransport::receive(&mut transport)
                .await
                .is_some(),
            "the transport must forward the notification"
        );
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_secs(2),
                BrokerStreamTransport::receive(&mut transport),
            )
            .await
            .expect("request-less connection receive must complete")
            .is_none(),
            "a request-less connection must close after request half-close"
        );
        drop(client_reader);
    }

    #[tokio::test]
    async fn flushed_response_is_observable_before_transport_completes() {
        let (server, client) = tokio::net::UnixStream::pair().expect("UnixStream pair");
        let mut transport = BrokerStreamTransport::new(BrokerStream::Unix(server));
        let (client_reader, mut client_writer) = client.into_split();

        client_writer
            .write_all(
                br#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tracedecay_files","arguments":{}}}
            "#,
            )
            .await
            .expect("request");
        client_writer.flush().await.expect("flush request");
        BrokerStreamTransport::receive(&mut transport)
            .await
            .expect("request accepted");

        let response = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "result": {"content": [{"type": "text", "text": "delivered"}]}
        }))
        .expect("typed response");
        BrokerStreamTransport::send(&transport, response)
            .await
            .expect("transport response write and flush");

        let mut client_reader = BufReader::new(client_reader);
        let mut line = String::new();
        client_reader
            .read_line(&mut line)
            .await
            .expect("flushed response");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&line).expect("response JSON")["id"],
            serde_json::json!(2)
        );
    }
}
