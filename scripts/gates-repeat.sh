#!/bin/sh
# Prova de estabilidade dos gates: roda `scripts/gates.sh` N vezes seguidas e para na primeira falha.
# Uso: scripts/gates-repeat.sh [n]          (default: 5)
#      GATES_STRESS=1 scripts/gates-repeat.sh [n]
# GATES_STRESS=1 sobe, durante as execuções, um container consumidor de CPU por núcleo,
# para simular uma máquina mais lenta que a do desenvolvedor (ex.: a do corretor).
# Saída: 0 se todas passam; 1 na primeira falha; 2 com argumento inválido.
set -eu

cd "$(dirname "$0")/.."

usage() {
  echo "Uso: scripts/gates-repeat.sh [n]"
}

N="${1:-5}"
case "$N" in
  -h | --help) usage; exit 0 ;;
  '' | *[!0-9]* | 0) usage; exit 2 ;;
esac

PROJECT="${COMPOSE_PROJECT_NAME:-catraca}"
HOGS=""

cleanup() {
  for h in $HOGS; do docker rm -f "$h" >/dev/null 2>&1 || true; done
}
trap cleanup EXIT
trap 'exit 130' INT TERM

if [ "${GATES_STRESS:-0}" = "1" ]; then
  cores=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)
  i=1
  while [ "$i" -le "$cores" ]; do
    name="$PROJECT-cpuhog-$i"
    docker run -d --rm --name "$name" alpine:3.20 sh -c 'while :; do :; done' >/dev/null
    HOGS="$HOGS $name"
    i=$((i + 1))
  done
  echo "gates:repeat: estresse ligado ($cores consumidores de CPU)"
fi

i=1
while [ "$i" -le "$N" ]; do
  echo "== gates $i/$N"
  if ! sh scripts/gates.sh; then
    echo "gates:repeat: FALHOU na execução $i/$N" >&2
    exit 1
  fi
  i=$((i + 1))
done
echo "gates:repeat: OK ($N/$N)"
