# Same Postgres major as the `db` service. The Alpine release matches the app
# image, which copies pg_dump from here.
FROM postgres:16-alpine3.25
COPY --chmod=755 backup/*.sh /usr/local/bin/
# uid 1000 is `node` in the app image, which writes pre-migration backups into
# the same volume.
RUN mkdir -m 700 /backups && chown 1000:1000 /backups
USER 1000:1000
ENTRYPOINT []
CMD ["schedule.sh"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["healthcheck.sh"]
