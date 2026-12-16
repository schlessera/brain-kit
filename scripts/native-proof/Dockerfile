# Dependency setup precedes offline runtime; tests never install packages.
FROM ubuntu@sha256:33ceb71981b602c1a7443a53469e4dba065f7503eab3078a2d7a57a2ab987517
# A mirror can drop an archive after a successful index refresh. Retry both
# fetches inside the same budget. On download failure let APT also fetch
# the same signed security suite from the main Ubuntu archive.
RUN timeout --kill-after=10s 600s sh -ec ' \
    export DEBIAN_FRONTEND=noninteractive; \
    bounded_apt() { apt-get -o Acquire::Retries=5 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 "$@"; }; \
    set -- install -y --no-install-recommends btrfs-progs util-linux python3 bubblewrap libseccomp2 git iproute2 openssl ca-certificates; \
    for attempt in 1 2 3; do \
        if bounded_apt -o APT::Update::Error-Mode=any update; then \
            if bounded_apt --download-only "$@"; then break; fi; \
            sed -i "s|^URIs: http://security[.]ubuntu[.]com/ubuntu/$|& http://archive.ubuntu.com/ubuntu/|" /etc/apt/sources.list.d/ubuntu.sources; \
        fi; \
        if [ "$attempt" = 3 ]; then exit 1; fi; \
        sleep 5; \
    done; \
    bounded_apt --no-download "$@"; \
    rm -rf /var/lib/apt/lists/*'
ENTRYPOINT ["python3"]
