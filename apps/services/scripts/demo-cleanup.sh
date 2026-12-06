stop_stack() {
  docker compose rm -sfv && docker compose down -v --rmi local || return 1
  local remaining
  remaining=$(docker image ls -q --filter "reference=$EUTHYNA_IMAGE") || return 1
  if [[ -n "$remaining" ]]; then
    docker image rm "$EUTHYNA_IMAGE"
  fi
}
