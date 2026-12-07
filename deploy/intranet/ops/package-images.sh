#!/usr/bin/env bash
# Separa a preparação ONLINE do pacote de imagens da sua carga/uso OFFLINE no servidor da loja.
#
# Preparação (máquina com internet):
#   ops/package-images.sh build <versão> [--out deploy/intranet/bundles/vapt-vupt-<versão>.tar.gz]
#   ops/package-images.sh build 0.3.0 --no-pull --out /tmp/vapt-vupt-0.3.0.tar.gz
#
# Carga no servidor da loja (100% sem internet):
#   ops/package-images.sh load /caminho/vapt-vupt-0.3.0.tar.gz
#
# Variáveis opcionais: VV_POSTGRES_IMAGE, VV_KEYCLOAK_IMAGE, VV_CADDY_IMAGE, VV_BUILD_ARGS.
source "$(dirname "$0")/lib.sh"

cmd="${1:-}"
[ -n "$cmd" ] || die "uso: $0 build <versão> [--out <arquivo.tar.gz>] [--no-pull] [--with-rclone] | load <arquivo.tar[.gz]>"
shift

pg_img="${VV_POSTGRES_IMAGE:-postgres:17}"
kc_img="${VV_KEYCLOAK_IMAGE:-keycloak/keycloak:26.4}"
caddy_img="${VV_CADDY_IMAGE:-caddy:2.11}"
rclone_img="${VV_RCLONE_IMAGE:-rclone/rclone:1.71}"

case "$cmd" in
 build)
  version="${1:-}"
  [ -n "$version" ] || die "informe a versão da imagem (ex.: 0.3.0; nunca latest)"
  [ "$version" != "latest" ] || die "não use a tag latest"
  shift
  out="" no_pull=0 with_rclone="${VV_INCLUDE_RCLONE:-0}"
  while [ $# -gt 0 ]; do
   case "$1" in
    --out) out="${2:-}"; shift 2 ;;
    --no-pull) no_pull=1; shift ;;
    --with-rclone) with_rclone=1; shift ;;
    *) die "opção desconhecida: $1" ;;
   esac
  done
  app_img="${VV_APP_IMAGE_NAME:-vapt-vupt-app}:$version"

  log "Construindo imagem de produção $app_img a partir de deploy/cloud/Dockerfile"
  # shellcheck disable=SC2086
  docker build ${VV_BUILD_ARGS:-} -f "$VV_CLOUD_DIR/Dockerfile" --build-arg "VV_VERSION=$version" -t "$app_img" "$VV_REPO_DIR"

  base_images=("$pg_img" "$kc_img" "$caddy_img")
  [ "$with_rclone" = 1 ] && base_images+=("$rclone_img")
  for img in "${base_images[@]}"; do
   if ! docker image inspect "$img" >/dev/null 2>&1; then
    [ "$no_pull" = 0 ] || die "imagem $img ausente localmente e --no-pull ativo"
    log "Baixando imagem base $img"
    docker pull "$img"
   else
    log "Imagem já presente localmente: $img"
   fi
  done

  images=("$app_img" "${base_images[@]}")
  log "Imagens prontas localmente:"
  for img in "${images[@]}"; do
   id=$(docker image inspect -f '{{.Id}}' "$img")
   sz=$(docker image inspect -f '{{.Size}}' "$img" | awk '{printf "%.0f MB", $1/1e6}')
   printf '  - %s (%s, %s)\n' "$img" "${id:0:19}" "$sz"
  done

  if [ -n "$out" ]; then
   mkdir -p "$(dirname "$out")"
   log "Exportando pacote offline para $out"
   case "$out" in
    *.tar.gz|*.tgz) docker save "${images[@]}" | gzip -1 > "$out" ;;
    *) docker save -o "$out" "${images[@]}" ;;
   esac
   manifest="${out}.manifest.txt"
   {
    echo "# Pacote offline Vapt-Vupt (intranet)"
    echo "created_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "git_sha=$(git -C "$VV_REPO_DIR" rev-parse HEAD 2>/dev/null || echo unknown)"
    for img in "${images[@]}"; do
     printf '%s\t%s\t%s\n' "$img" "$(docker image inspect -f '{{.Id}}' "$img")" "$(docker image inspect -f '{{index .RepoDigests 0}}' "$img" 2>/dev/null || true)"
    done
   } > "$manifest"
   (cd "$(dirname "$out")" && sha256sum "$(basename "$out")" "$(basename "$manifest")" > "$(basename "$out").sha256")
   log "Pacote salvo: $out ($(du -h "$out" | cut -f1))"
   log "Manifesto:    $manifest"
   log "Checksum:     ${out}.sha256"
  fi
  ;;

 load)
  bundle="${1:-}"
  [ -n "$bundle" ] && [ -f "$bundle" ] || die "arquivo do pacote ausente: $bundle"
  if [ -f "${bundle}.sha256" ]; then
   log "Conferindo SHA-256 em ${bundle}.sha256"
   (cd "$(dirname "$bundle")" && sha256sum -c "$(basename "${bundle}.sha256")")
  else
   log "Aviso: arquivo ${bundle}.sha256 não encontrado; conferência de integridade ignorada"
  fi
  log "Carregando imagens de $bundle (sem acesso à internet)"
  case "$bundle" in
   *.tar.gz|*.tgz) gzip -dc "$bundle" | docker load ;;
   *) docker load -i "$bundle" ;;
  esac
  log "Carga offline concluída. Confira VV_APP_IMAGE e tags no deploy/intranet/.env."
  ;;

 *)
  die "subcomando inválido: $cmd (use build ou load)"
  ;;
esac
