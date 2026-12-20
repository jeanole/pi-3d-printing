#!/bin/sh
# Links the host packages of a Pi Roam checkout (../pi) into node_modules, for type-checking only.
cd "$(dirname "$0")/.." || exit 1
PI=${PI:-../pi}
for p in @earendil-works/chord @earendil-works/elanor-react @earendil-works/elanor-icons-react @types/react @types/react-dom react react-dom @base-ui/react marked; do
	[ -e "node_modules/$p" ] || { mkdir -p "node_modules/$(dirname "$p")"; ln -s "$(cd "$PI" && pwd)/node_modules/$p" "node_modules/$p"; }
done
