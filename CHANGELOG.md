# Changelog

## [0.5.1](https://github.com/fx/mcp-arr/compare/v0.5.0...v0.5.1) (2027-01-02)


### Bug Fixes

* **tools:** refuse a wrong-kind media reference in import inspect ([#195](https://github.com/fx/mcp-arr/issues/195)) ([40b2d0e](https://github.com/fx/mcp-arr/commit/40b2d0e94abf662607a9d15acf6a15829e107202))
* **tools:** say which reference to pass for a refused one ([#193](https://github.com/fx/mcp-arr/issues/193)) ([1f2e6f4](https://github.com/fx/mcp-arr/commit/1f2e6f4b12932b37fd11d7b7ec896be799d7d339))

## [0.5.0](https://github.com/fx/mcp-arr/compare/v0.4.0...v0.5.0) (2026-12-27)


### Features

* **fixtures:** screen music bodies and key vocabulary to applications ([#84](https://github.com/fx/mcp-arr/issues/84)) ([2c65ced](https://github.com/fx/mcp-arr/commit/2c65cedb36c024213db611cc6340b1f9af0eecc0))
* **jobs:** follow and cancel Lidarr jobs ([#88](https://github.com/fx/mcp-arr/issues/88)) ([86cf3e3](https://github.com/fx/mcp-arr/commit/86cf3e3390be2415356b0792aa0155b1dbcb6bb1))
* **lidarr:** add Lidarr artists and albums under the per-artist claim ([#100](https://github.com/fx/mcp-arr/issues/100)) ([c214e15](https://github.com/fx/mcp-arr/commit/c214e15e03b3975a19411bacb21fab48f12bb4b1))
* **lidarr:** delete Lidarr artists and albums, and rename their files ([#98](https://github.com/fx/mcp-arr/issues/98)) ([c5daa35](https://github.com/fx/mcp-arr/commit/c5daa35ec44f2d84169a413ba7ddb7cb1d654494))
* **lidarr:** delete track files from a single album ([#105](https://github.com/fx/mcp-arr/issues/105)) ([6f85e57](https://github.com/fx/mcp-arr/commit/6f85e577559392753f08f89ee92ff6489fb62f27))
* **lidarr:** import a Lidarr album as one guarded group ([#95](https://github.com/fx/mcp-arr/issues/95)) ([fc1914f](https://github.com/fx/mcp-arr/commit/fc1914f04da063941d5e43c44e26ee3d66310eee))
* **lidarr:** inspect Lidarr manual imports by album ([#92](https://github.com/fx/mcp-arr/issues/92)) ([b0aaf10](https://github.com/fx/mcp-arr/commit/b0aaf10ebc1455f4f2de36bbecfffdd4bf5d68f1))
* **lidarr:** mark Lidarr grabs failed, remove blocklist records, and route downloads to import ([#102](https://github.com/fx/mcp-arr/issues/102)) ([e6308a2](https://github.com/fx/mcp-arr/commit/e6308a2fff2c3865ea2dd12c8fc200aeb83902de))
* **lidarr:** reprocess a Lidarr album group as one ([#93](https://github.com/fx/mcp-arr/issues/93)) ([40174a8](https://github.com/fx/mcp-arr/commit/40174a8b39ba4fb0796caca8728f59aeb74a48c8))
* **lidarr:** resolve a single-row Lidarr queue download ([#91](https://github.com/fx/mcp-arr/issues/91)) ([0d87a92](https://github.com/fx/mcp-arr/commit/0d87a920ba22f317830ab66d797a073c5e696cef))
* **lidarr:** search, grab, and start automatic searches on Lidarr ([#90](https://github.com/fx/mcp-arr/issues/90)) ([387fbfe](https://github.com/fx/mcp-arr/commit/387fbfe6a4b09b570d556fa3601be2e897171e0c))
* **lidarr:** serialize writes to one artist under a per-artist claim ([#97](https://github.com/fx/mcp-arr/issues/97)) ([29d5395](https://github.com/fx/mcp-arr/commit/29d53950c35e9f01b82fd6ba796a90aaa5e2cd71))
* **lidarr:** serve Lidarr read-only through the arr toolset ([#86](https://github.com/fx/mcp-arr/issues/86)) ([d9aa500](https://github.com/fx/mcp-arr/commit/d9aa500bc5a8db6292962217adce4ad8eb56088c))
* **lidarr:** serve monitoring and edits of Lidarr records ([#89](https://github.com/fx/mcp-arr/issues/89)) ([fcb606f](https://github.com/fx/mcp-arr/commit/fcb606fc54e805d3eef370f163075a360100ec98))
* **lidarr:** validate album files for bulk deletion ([#135](https://github.com/fx/mcp-arr/issues/135)) ([2a37d9e](https://github.com/fx/mcp-arr/commit/2a37d9ec4dcfdfa5df8359b8fedd2f6338bff0ee))
* **media:** describe the artist and album kinds before publishing them ([#99](https://github.com/fx/mcp-arr/issues/99)) ([ec2ab8d](https://github.com/fx/mcp-arr/commit/ec2ab8dbf89da17121a8bdaba35d2c778137ad6d))
* **media:** find and add music before the kinds are published ([#103](https://github.com/fx/mcp-arr/issues/103)) ([05a2943](https://github.com/fx/mcp-arr/commit/05a29439152c4e2ad07ad547dbb9f4f858b63c82))
* **media:** fix stuck music downloads before the kinds are published ([#101](https://github.com/fx/mcp-arr/issues/101)) ([6d76a85](https://github.com/fx/mcp-arr/commit/6d76a851fc937d4f3704df466779448d656b32ba))
* **media:** guard automatic import of missing album tracks ([#106](https://github.com/fx/mcp-arr/issues/106)) ([70f9395](https://github.com/fx/mcp-arr/commit/70f9395c737ed7340f7b9236fb5f0a5fbed89566))
* **media:** judge artist downloads by their albums ([#134](https://github.com/fx/mcp-arr/issues/134)) ([5609a1c](https://github.com/fx/mcp-arr/commit/5609a1c74134d31a256a39e9df149fa2bc3d389c))
* **media:** publish artists and albums across all six tools ([#140](https://github.com/fx/mcp-arr/issues/140)) ([aeb514b](https://github.com/fx/mcp-arr/commit/aeb514bef1fcd8ede16561539422a0a1394d7804))
* **media:** publish title ids as plain strings ([#141](https://github.com/fx/mcp-arr/issues/141)) ([b7496c5](https://github.com/fx/mcp-arr/commit/b7496c55d828467c045a4967d000e1d49913312f))
* **media:** remove albums by turning off monitoring ([#139](https://github.com/fx/mcp-arr/issues/139)) ([47bd8da](https://github.com/fx/mcp-arr/commit/47bd8da75227a974cb504ed1bf514935bf86697d))
* **media:** remove artists under the shared library claim ([#136](https://github.com/fx/mcp-arr/issues/136)) ([5d6a46c](https://github.com/fx/mcp-arr/commit/5d6a46c8e147c406167da5a8ac52222211916063))
* **media:** report album status and search music again before publishing ([#104](https://github.com/fx/mcp-arr/issues/104)) ([cb074e3](https://github.com/fx/mcp-arr/commit/cb074e3cc529fafd5e11f99754d4b152b20fc129))
* **media:** report music activity by album in the status overview ([#138](https://github.com/fx/mcp-arr/issues/138)) ([6c3400a](https://github.com/fx/mcp-arr/commit/6c3400a6db4a7d8071e99c3d04a572e9cdc175fc))
* **state:** allow sibling imports to share download targets ([#115](https://github.com/fx/mcp-arr/issues/115)) ([1cc3050](https://github.com/fx/mcp-arr/commit/1cc30502f4e8f433a00bf8c70538e825a0dddafd))
* **state:** compare music add destinations with file deletions ([#118](https://github.com/fx/mcp-arr/issues/118)) ([e395fde](https://github.com/fx/mcp-arr/commit/e395fde1d9d405738407d5953ffa0a2b6feb9da8))
* **state:** compare music file paths and artist folders conservatively ([#114](https://github.com/fx/mcp-arr/issues/114)) ([fd636fc](https://github.com/fx/mcp-arr/commit/fd636fcb29051bacd9ffac4eda1825c21a34e673))
* **state:** retain music write reservations throughout overlapping calls ([#119](https://github.com/fx/mcp-arr/issues/119)) ([f5aa24f](https://github.com/fx/mcp-arr/commit/f5aa24f6ecbe30b26003f8644dd182bfee88bb4c))


### Bug Fixes

* **acquisition:** hold back a release whose grab lost its answer ([#154](https://github.com/fx/mcp-arr/issues/154)) ([ac10408](https://github.com/fx/mcp-arr/commit/ac10408a78f4bb6ef752afac9bef6c993b73a9f4))
* **acquisition:** hold release and import text to one rule ([#149](https://github.com/fx/mcp-arr/issues/149)) ([52fa57e](https://github.com/fx/mcp-arr/commit/52fa57ef2525ab4dd2764538eb452044cabe3d0e))
* **activity:** confirm a lost change only from a whole read ([#150](https://github.com/fx/mcp-arr/issues/150)) ([4d201b1](https://github.com/fx/mcp-arr/commit/4d201b14f5eb710309e94104a25517c60a936ab8))
* **activity:** hold release titles to the rule of the text beside them ([#147](https://github.com/fx/mcp-arr/issues/147)) ([e434f94](https://github.com/fx/mcp-arr/commit/e434f94fe9963aff3dc393b1cd328e25bc404f1c))
* **http:** report a read answered 502, 503 or 504 as unavailable ([#189](https://github.com/fx/mcp-arr/issues/189)) ([3513e3a](https://github.com/fx/mcp-arr/commit/3513e3a77363ad2801c01b56c6c161a8faa9038e))
* **import:** compare and send labels as the application reported them ([#151](https://github.com/fx/mcp-arr/issues/151)) ([ac17bdb](https://github.com/fx/mcp-arr/commit/ac17bdb67b9250b89f5141c9e555167d658a8913))
* **import:** hide a scan's folder name and download id in messages ([#158](https://github.com/fx/mcp-arr/issues/158)) ([2663763](https://github.com/fx/mcp-arr/commit/26637638da47b41961a432b8ed7bd813cbdd8f21))
* **import:** hide an identifier that crosses a length limit whole ([#161](https://github.com/fx/mcp-arr/issues/161)) ([9a032d3](https://github.com/fx/mcp-arr/commit/9a032d3c0056fce06cc0ad9bcc9bc55fb0576c5c))
* **import:** hide known names and repeated credentials whole in messages ([#160](https://github.com/fx/mcp-arr/issues/160)) ([80e8f59](https://github.com/fx/mcp-arr/commit/80e8f59e04ea67bd81b07ef75b661c58844f0d26))
* **import:** refuse an import whose answers are incomplete ([#159](https://github.com/fx/mcp-arr/issues/159)) ([a8696c0](https://github.com/fx/mcp-arr/commit/a8696c05e157b6b1bb90540b776b533031ca09d8))
* **import:** send a scanned quality back whole ([#94](https://github.com/fx/mcp-arr/issues/94)) ([6f2cfed](https://github.com/fx/mcp-arr/commit/6f2cfed662643498fd1ecf3f6b9017826e8bc19e))
* keep a write whose answer was lost unknown until a read settles it ([#146](https://github.com/fx/mcp-arr/issues/146)) ([37e2f17](https://github.com/fx/mcp-arr/commit/37e2f17894438a3c4d4192aef560ed7defd16c47))
* **library:** refuse writes that rest on an unreadable answer ([#153](https://github.com/fx/mcp-arr/issues/153)) ([f36bcd8](https://github.com/fx/mcp-arr/commit/f36bcd80b04763205a0d922a35cc029f8f47053f))
* **library:** report a conflict when an add is answered 409 ([#164](https://github.com/fx/mcp-arr/issues/164)) ([cf958cd](https://github.com/fx/mcp-arr/commit/cf958cd038726dfda785ac582c4e7a285c0c9be0))
* **lidarr:** coordinate library deletion with album imports ([#133](https://github.com/fx/mcp-arr/issues/133)) ([c6532fa](https://github.com/fx/mcp-arr/commit/c6532fa37204205bba92f8120ce7460e84d36f19))
* **lidarr:** keep album imports protected after a lost command reply ([#113](https://github.com/fx/mcp-arr/issues/113)) ([ed60494](https://github.com/fx/mcp-arr/commit/ed60494ec5abd3d261d604ec1d704840ef3269f9))
* **lidarr:** keep unanswered replacements protected after queue removal ([#121](https://github.com/fx/mcp-arr/issues/121)) ([349939c](https://github.com/fx/mcp-arr/commit/349939c6e7db8a19e560444bae442e3ddfe902d6))
* **lidarr:** match confirmed adds to the local artist ([#123](https://github.com/fx/mcp-arr/issues/123)) ([ee3a8ef](https://github.com/fx/mcp-arr/commit/ee3a8ef9254187edbc8f79bd8a054f23f475d7b6))
* **lidarr:** protect adds against concurrent file deletions ([#130](https://github.com/fx/mcp-arr/issues/130)) ([bab6249](https://github.com/fx/mcp-arr/commit/bab62499f6840d33c59733b5820efd0fc40a2234))
* **lidarr:** protect album imports during queue removal ([#132](https://github.com/fx/mcp-arr/issues/132)) ([1c1db2a](https://github.com/fx/mcp-arr/commit/1c1db2a1eeb2ec088603585c0617f7adf12b88b0))
* **lidarr:** reject ambiguous source paths within an album import ([#125](https://github.com/fx/mcp-arr/issues/125)) ([7456e9b](https://github.com/fx/mcp-arr/commit/7456e9bcba0e84070169bea0c249db22ebe0e705))
* **lidarr:** reserve source files across album imports ([#128](https://github.com/fx/mcp-arr/issues/128)) ([84830ff](https://github.com/fx/mcp-arr/commit/84830ffc1469269a5fe6079517e423290f19633b))
* **lidarr:** resume past occupied files in bounded fix batches ([#131](https://github.com/fx/mcp-arr/issues/131)) ([873988b](https://github.com/fx/mcp-arr/commit/873988bfd3b02f299a91273970f4d8e8b661e6b5))
* **lidarr:** retain album reservations through overlapping file deletions ([#129](https://github.com/fx/mcp-arr/issues/129)) ([5654207](https://github.com/fx/mcp-arr/commit/565420798450f8714850559a927f80c0795d1d2b))
* **lidarr:** verify the command before releasing an album import ([#112](https://github.com/fx/mcp-arr/issues/112)) ([87f12ed](https://github.com/fx/mcp-arr/commit/87f12ed3e1ef38169f810c547fac9c6cd4130cb7))
* **media:** advise no repeat after an unexpected failure ([#167](https://github.com/fx/mcp-arr/issues/167)) ([6b6d5aa](https://github.com/fx/mcp-arr/commit/6b6d5aa480e2d251115e784798005ff54dfd8660))
* **media:** advise no second search after a lost answer ([#168](https://github.com/fx/mcp-arr/issues/168)) ([93f7bf6](https://github.com/fx/mcp-arr/commit/93f7bf6528fbfbbf6c84e9b18ab402ff4178b213))
* **media:** guard writes while album removal is unresolved ([#137](https://github.com/fx/mcp-arr/issues/137)) ([160ba81](https://github.com/fx/mcp-arr/commit/160ba81ac24e4a3305c733e30b6d18e62d2686ec))
* **media:** keep an import whose client reports a failure ([#156](https://github.com/fx/mcp-arr/issues/156)) ([e15efa8](https://github.com/fx/mcp-arr/commit/e15efa82a68c53054e7bd5c193dd63a50e786e98))
* **media:** leave a download alone when the queue does not say what it is ([#155](https://github.com/fx/mcp-arr/issues/155)) ([b1896df](https://github.com/fx/mcp-arr/commit/b1896df112cd912ec05d717dc317ffa405913f8b))
* **media:** name a safe step after an unfinished removal ([#177](https://github.com/fx/mcp-arr/issues/177)) ([bf6fb42](https://github.com/fx/mcp-arr/commit/bf6fb4240fd8119fff0b47a132d6464a69e7acb9))
* **media:** name what helps after a refused or failed lookup ([#170](https://github.com/fx/mcp-arr/issues/170)) ([6135532](https://github.com/fx/mcp-arr/commit/6135532b9666f2af86a67be84122b2f8cff3be10))
* **media:** name what helps when an earlier change is in the way ([#172](https://github.com/fx/mcp-arr/issues/172)) ([ccc1396](https://github.com/fx/mcp-arr/commit/ccc13962346dcbecf79f8ee43a55101af569b3e6))
* **media:** offer the add that avoids a missing profile ([#169](https://github.com/fx/mcp-arr/issues/169)) ([0fcf87e](https://github.com/fx/mcp-arr/commit/0fcf87e8b58955f07a2ca7ed9c2e48313c0e04b7))
* **media:** report a download that left the queue as gone ([#190](https://github.com/fx/mcp-arr/issues/190)) ([546600e](https://github.com/fx/mcp-arr/commit/546600e3fdd3bc0f1bad3538dc9d51f535f57d26))
* **media:** say what helps after an add without a search ([#174](https://github.com/fx/mcp-arr/issues/174)) ([96141cb](https://github.com/fx/mcp-arr/commit/96141cb67ac946d9964ffe63c148c80915c03488))
* **media:** say what helps after an album search that failed ([#175](https://github.com/fx/mcp-arr/issues/175)) ([39a1ec7](https://github.com/fx/mcp-arr/commit/39a1ec74df5fffaffc68cead33a8ea7d357a87c4))
* **media:** send a fix without an answer to the operator ([#173](https://github.com/fx/mcp-arr/issues/173)) ([b9f14e2](https://github.com/fx/mcp-arr/commit/b9f14e283659d60b7b6f6f2206b9aae287e63932))
* **media:** send an add of unknown outcome to the operator ([#180](https://github.com/fx/mcp-arr/issues/180)) ([b83b1b5](https://github.com/fx/mcp-arr/commit/b83b1b590ab1f8bd83b4e6911a5f49a11c3b7fee))
* **queue:** try a failed item again after an earlier success ([#188](https://github.com/fx/mcp-arr/issues/188)) ([985a911](https://github.com/fx/mcp-arr/commit/985a9111ceaddb110e8907cff0efc0784edbe16a))
* **security:** withhold configured API keys from instance-written messages and labels ([#96](https://github.com/fx/mcp-arr/issues/96)) ([8765b21](https://github.com/fx/mcp-arr/commit/8765b21a314f01575034af63ec1326125447e5b7))
* **tools:** answer a repeated apply before probing the application ([#178](https://github.com/fx/mcp-arr/issues/178)) ([bafd26a](https://github.com/fx/mcp-arr/commit/bafd26ae0943c17d9403942fa042fcb85c2f94b5))
* **tools:** do not start work again for a lost job reference ([#181](https://github.com/fx/mcp-arr/issues/181)) ([c9f002f](https://github.com/fx/mcp-arr/commit/c9f002fe6a2c99ecd56e1a90477c68bfe1bfcd48))
* **tools:** let a summary error follow the failures it sums up ([#182](https://github.com/fx/mcp-arr/issues/182)) ([4f5d7bb](https://github.com/fx/mcp-arr/commit/4f5d7bbf4967bf7bef4380d6bc21b2095d3c3cfb))
* **tools:** list only the effects an apply requested ([#184](https://github.com/fx/mcp-arr/issues/184)) ([643e6eb](https://github.com/fx/mcp-arr/commit/643e6eb81de7983a0e7ce02de36bcee81c3f0cd3))
* **tools:** list the effects of a write whose answer was lost ([#191](https://github.com/fx/mcp-arr/issues/191)) ([d660589](https://github.com/fx/mcp-arr/commit/d660589f8ae2e79fd41af4cd58d5ea6150b16f5a))
* **tools:** make receipt and plan hints fit what they report ([#187](https://github.com/fx/mcp-arr/issues/187)) ([02aa829](https://github.com/fx/mcp-arr/commit/02aa829b951a1ab13fb81395d208192b7a3638e0))
* **tools:** name the argument a refused call leaves out ([#163](https://github.com/fx/mcp-arr/issues/163)) ([669205a](https://github.com/fx/mcp-arr/commit/669205a2a026ce19e284884e9404d80909e4e74c))
* **tools:** name the argument an application does not take ([#186](https://github.com/fx/mcp-arr/issues/186)) ([8f88c91](https://github.com/fx/mcp-arr/commit/8f88c912cf5e3e9d66b3500e0d2dc026f1d19c94))
* **tools:** never send a lost mark-failed twice ([#171](https://github.com/fx/mcp-arr/issues/171)) ([2a0a11b](https://github.com/fx/mcp-arr/commit/2a0a11b4ab99380cbcbc23aa5d17fcfa07443e8f))
* **tools:** report a failed Sonarr or Radarr metadata service ([#192](https://github.com/fx/mcp-arr/issues/192)) ([3f9218c](https://github.com/fx/mcp-arr/commit/3f9218c7505fd9c3d09676deaf05dc44be07ea98))
* **tools:** report a missing route as an unexpected response ([#179](https://github.com/fx/mcp-arr/issues/179)) ([e6dd4f3](https://github.com/fx/mcp-arr/commit/e6dd4f3a9eec3ac3c39eaf5febd6ca23079a96dc))
* **tools:** say what to check after a write whose answer was lost ([#176](https://github.com/fx/mcp-arr/issues/176)) ([d794ea9](https://github.com/fx/mcp-arr/commit/d794ea93eae44de02862de60e1f3960e3d22f840))
* **tools:** say when only the application itself can act ([#183](https://github.com/fx/mcp-arr/issues/183)) ([2c27e89](https://github.com/fx/mcp-arr/commit/2c27e899a00602e8d64403471f74f6a16a84ca3b))
* **tools:** say which form takes a misplaced argument ([#162](https://github.com/fx/mcp-arr/issues/162)) ([9bc0bb5](https://github.com/fx/mcp-arr/commit/9bc0bb556db1de828a7cff790e2f53cc0e9547c2))
* **tools:** say who can help an import without room or data ([#185](https://github.com/fx/mcp-arr/issues/185)) ([c1d8b22](https://github.com/fx/mcp-arr/commit/c1d8b22e26c3bcecc8742b47edd25e766f7ff7f7))
* **tools:** settle a refused library change as failed ([#148](https://github.com/fx/mcp-arr/issues/148)) ([e837294](https://github.com/fx/mcp-arr/commit/e8372940d25434e841585848730f816671380581))

## [0.4.0](https://github.com/fx/mcp-arr/compare/v0.3.0...v0.4.0) (2026-12-09)


### ⚠ BREAKING CHANGES

* **toolsets:** a process started without ARR_MCP_TOOLSET now publishes the media tools instead of the fourteen arr tools. Set ARR_MCP_TOOLSET=arr to keep the previous tools, or ARR_MCP_TOOLSET=all to publish both.

### Features

* **docker:** publish a container image to GHCR from CI ([#74](https://github.com/fx/mcp-arr/issues/74)) ([c4abf44](https://github.com/fx/mcp-arr/commit/c4abf44d0a8c7d263333add20903c670735294f8))
* **fixtures:** record fixtures at more than one version per application ([#75](https://github.com/fx/mcp-arr/issues/75)) ([29a07bc](https://github.com/fx/mcp-arr/commit/29a07bcfe0f52d84378236f9e61c75b2b494d838))
* **media:** add an opt-in media toolset with find and add ([#72](https://github.com/fx/mcp-arr/issues/72)) ([37e9ff8](https://github.com/fx/mcp-arr/commit/37e9ff83c9ea63d4be456220b4d8a8075e1d1946))
* **media:** add media status, fix, search again and opt-in remove ([#73](https://github.com/fx/mcp-arr/issues/73)) ([6db1740](https://github.com/fx/mcp-arr/commit/6db1740696743c3d1ae4cdf213f8230b0f9d691a))
* **toolsets:** publish the media toolset by default ([#76](https://github.com/fx/mcp-arr/issues/76)) ([101587a](https://github.com/fx/mcp-arr/commit/101587a5ded7a329211f0379af44d882c25e08ed))
* **transport:** serve MCP over Streamable HTTP behind a bearer token ([#70](https://github.com/fx/mcp-arr/issues/70)) ([3f7d08d](https://github.com/fx/mcp-arr/commit/3f7d08d9552a007b1942451373654c46822d89b3))


### Bug Fixes

* **deps:** upgrade the MCP SDK to 1.32.2 and zod to 4.6.7 ([#77](https://github.com/fx/mcp-arr/issues/77)) ([e86db92](https://github.com/fx/mcp-arr/commit/e86db92589f3328ef0f3a32917c79e159d121cd9))
* **docker:** bump node to 22.23.5 and pin base by digest ([#78](https://github.com/fx/mcp-arr/issues/78)) ([8b21de9](https://github.com/fx/mcp-arr/commit/8b21de96628f19227bb89822d7026a23ed56fb9a))
* **docker:** bump node to 22.24.0 ([#79](https://github.com/fx/mcp-arr/issues/79)) ([8123a88](https://github.com/fx/mcp-arr/commit/8123a88e7edb12f1cf72898de6e572ee7c54fa08))

## [0.3.0](https://github.com/fx/mcp-arr/compare/v0.2.0...v0.3.0) (2026-08-29)


### ⚠ BREAKING CHANGES

* **tools:** a wanted-list `arr_search_start` now requires `application` and no longer accepts `applications`. A call naming `applications: ["sonarr"]`, or naming neither, is refused against the published schema; send `application: "sonarr"` instead, and run the other application as a second call.
* **tools:** withdraw the configuration write surface ([#56](https://github.com/fx/mcp-arr/issues/56))

### Features

* **config:** make the upstream timeout configurable and default it to 30s ([#68](https://github.com/fx/mcp-arr/issues/68)) ([28b18c2](https://github.com/fx/mcp-arr/commit/28b18c2edcba5eb28fb9f0643d893d4f57c85dc3))
* **tools:** let a collection query select result fields ([#58](https://github.com/fx/mcp-arr/issues/58)) ([084e3c9](https://github.com/fx/mcp-arr/commit/084e3c907d2a4b4da056563b5200f1ce1e39711b))
* **tools:** withdraw the configuration write surface ([#56](https://github.com/fx/mcp-arr/issues/56)) ([245cc21](https://github.com/fx/mcp-arr/commit/245cc21e6ea26da8a82d6ea4d56c66178ab2c6b6))


### Bug Fixes

* **acquisition:** tolerate an unmodelled flag shape and scrub every label a search returns ([#62](https://github.com/fx/mcp-arr/issues/62)) ([f27b948](https://github.com/fx/mcp-arr/commit/f27b948d38c1f84ea74174a0721cdf1db8046a01))
* **activity:** read the indexer status body prowlarr sends ([#66](https://github.com/fx/mcp-arr/issues/66)) ([022d1b4](https://github.com/fx/mcp-arr/commit/022d1b412e92f09cd93139b2f655163407f5b9bd))
* **configuration:** read exclusions from each application's own route ([#63](https://github.com/fx/mcp-arr/issues/63)) ([e68264f](https://github.com/fx/mcp-arr/commit/e68264fd293052a6e3b34d9aa13889232912082f))
* **configuration:** stop publishing the provider template catalogue ([#53](https://github.com/fx/mcp-arr/issues/53)) ([8b4fd2b](https://github.com/fx/mcp-arr/commit/8b4fd2bcb07755af9ddfeea9b088476660b8835d))
* **import:** send the reprocess request in the shape both applications accept ([#64](https://github.com/fx/mcp-arr/issues/64)) ([2ee38a1](https://github.com/fx/mcp-arr/commit/2ee38a11576a4e82889cee577d07998645bec2b0))
* **jobs:** refresh a job projection from its upstream command ([#65](https://github.com/fx/mcp-arr/issues/65)) ([efe08c6](https://github.com/fx/mcp-arr/commit/efe08c60915e711cd89b7a2f59515a79335250f3))
* **tools:** admit the planned cancellation envelope ([#60](https://github.com/fx/mcp-arr/issues/60)) ([4f5aabb](https://github.com/fx/mcp-arr/commit/4f5aabb2623d66d80547218c9c35340c875761f0))
* **tools:** publish a bounded output schema and generate selectable paths ([#55](https://github.com/fx/mcp-arr/issues/55)) ([92eac86](https://github.com/fx/mcp-arr/commit/92eac869f9f4e435f6877fa111bdfc884142119c))
* **tools:** require one application on a wanted-list search ([#61](https://github.com/fx/mcp-arr/issues/61)) ([2bcdc0e](https://github.com/fx/mcp-arr/commit/2bcdc0e2c96e81838680664db20d3a0088b01dfe))
* **tools:** stop publishing string length bounds in input schemas ([#57](https://github.com/fx/mcp-arr/issues/57)) ([d7c770f](https://github.com/fx/mcp-arr/commit/d7c770f54afbe64a6b1efbd7e589264c90063e76))

## [0.2.0](https://github.com/fx/mcp-arr/compare/v0.1.2...v0.2.0) (2026-08-28)


### Features

* **acquisition:** add normalized release search adapters ([#22](https://github.com/fx/mcp-arr/issues/22)) ([ec2d716](https://github.com/fx/mcp-arr/commit/ec2d716795f46f7c680b354c4ddc21900139189d))
* **acquisition:** add opaque release references and grab ([#27](https://github.com/fx/mcp-arr/issues/27)) ([ad8e164](https://github.com/fx/mcp-arr/commit/ad8e164ab32d55f5224197772566235a8a599b93))
* **acquisition:** implement and register arr_search_start ([#31](https://github.com/fx/mcp-arr/issues/31)) ([ad1e2e2](https://github.com/fx/mcp-arr/commit/ad1e2e2c3f551af73ae2d3a201f3d87728f508ec))
* **activity:** add bounded queue and activity readers ([#23](https://github.com/fx/mcp-arr/issues/23)) ([cc76d67](https://github.com/fx/mcp-arr/commit/cc76d673b220334e4d95568c41699ce85d437c90))
* **activity:** add Prowlarr indexer status and statistics views ([#26](https://github.com/fx/mcp-arr/issues/26)) ([e2e8deb](https://github.com/fx/mcp-arr/commit/e2e8deb4b9d4b5c2b1bb96cffbc9b128e2b3a80a))
* **activity:** add queue plan, apply, and reconciliation ([#41](https://github.com/fx/mcp-arr/issues/41)) ([8953779](https://github.com/fx/mcp-arr/commit/89537792be8937c10469228c1e0e50f2723605b5))
* **activity:** add queue references and bounded diagnosis ([#29](https://github.com/fx/mcp-arr/issues/29)) ([3046e6c](https://github.com/fx/mcp-arr/commit/3046e6c9780e56872dbe425cdcbd8c2faf728dae))
* **activity:** add typed history and blocklist mutation adapters ([#33](https://github.com/fx/mcp-arr/issues/33)) ([8a51458](https://github.com/fx/mcp-arr/commit/8a514585ff7b8c50b82a48d4dcd478148d2f479e))
* **activity:** compile typed queue transitions ([#35](https://github.com/fx/mcp-arr/issues/35)) ([fee6eb8](https://github.com/fx/mcp-arr/commit/fee6eb82f6e04c22c4a0ccbd933b3edcf66b3459))
* **activity:** register and verify arr_activity_change ([#37](https://github.com/fx/mcp-arr/issues/37)) ([ee2bf13](https://github.com/fx/mcp-arr/commit/ee2bf135881a1d9643c399d4ec82da524c6be936))
* **activity:** register and verify arr_activity_query ([#32](https://github.com/fx/mcp-arr/issues/32)) ([da87edf](https://github.com/fx/mcp-arr/commit/da87edfe84c2ae8cc1fc7f7b589246424062d356))
* **activity:** register and verify arr_queue_resolve ([#44](https://github.com/fx/mcp-arr/issues/44)) ([f1d699f](https://github.com/fx/mcp-arr/commit/f1d699f180f2aa6ed4a9a9e05c8727995e9a276e))
* **configuration:** add configuration observation foundations ([#25](https://github.com/fx/mcp-arr/issues/25)) ([e56fe5f](https://github.com/fx/mcp-arr/commit/e56fe5f5b1d7a6d1c0d483b00a6eca1804aa1e45))
* **configuration:** add provider tests and an explicit warning bypass ([#45](https://github.com/fx/mcp-arr/issues/45)) ([d7fd529](https://github.com/fx/mcp-arr/commit/d7fd5298c0f7629b74acee0827cb016904db8421))
* **configuration:** add typed desired-state patches and lossless writes ([#39](https://github.com/fx/mcp-arr/issues/39)) ([08956ae](https://github.com/fx/mcp-arr/commit/08956aea0a82f2a28305ce14991985f8775cb372))
* **configuration:** read profile and resource configuration safely ([#34](https://github.com/fx/mcp-arr/issues/34)) ([f2dd746](https://github.com/fx/mcp-arr/commit/f2dd74629babb4123358e08ecabb90af325eb59e))
* **configuration:** read provider configuration safely ([#30](https://github.com/fx/mcp-arr/issues/30)) ([8b137f5](https://github.com/fx/mcp-arr/commit/8b137f502c55d4803cd14481a6c0ccf7ebdd7e3d))
* **configuration:** register and verify the configuration tools ([#46](https://github.com/fx/mcp-arr/issues/46)) ([cc8269e](https://github.com/fx/mcp-arr/commit/cc8269e36334ab4cb60cd35a73742b8b7a65f91b))
* **configuration:** require resupplied secrets and verify an apply ([#42](https://github.com/fx/mcp-arr/issues/42)) ([56720d3](https://github.com/fx/mcp-arr/commit/56720d3fa4ba05fc7fd8031534265d6f22288c09))
* **configuration:** synchronize Prowlarr application mappings ([#43](https://github.com/fx/mcp-arr/issues/43)) ([b84e8de](https://github.com/fx/mcp-arr/commit/b84e8de42cc87760b3bc8c9380a8f2c02cb8f275))
* **http:** add redaction-preserving write support to the upstream client ([#24](https://github.com/fx/mcp-arr/issues/24)) ([b7569dd](https://github.com/fx/mcp-arr/commit/b7569dd9a88cd3f93f80c407fc92d1d4eb0c510a))
* **import:** add manual-import candidate discovery and references ([#47](https://github.com/fx/mcp-arr/issues/47)) ([0bb503a](https://github.com/fx/mcp-arr/commit/0bb503a4912ad8cd821eb00ba2c2f388bb422aa6))
* **import:** correct a mapping and validate before importing ([#48](https://github.com/fx/mcp-arr/issues/48)) ([8b2a118](https://github.com/fx/mcp-arr/commit/8b2a118f9430f7e3634a5806d1613a7281ba47d9))
* **import:** execute a validated manual import as a followable job ([#49](https://github.com/fx/mcp-arr/issues/49)) ([011b9ed](https://github.com/fx/mcp-arr/commit/011b9eda300c4fe0c4caf7e6ca91a57051862893))
* **library:** add rename preview and allowlisted path commands ([#38](https://github.com/fx/mcp-arr/issues/38)) ([2e5ab0c](https://github.com/fx/mcp-arr/commit/2e5ab0cbf699f23bb9ac47e53e9083e88e5cfaa6))
* **library:** add typed add and monitoring mutations ([#28](https://github.com/fx/mcp-arr/issues/28)) ([fcbfdb8](https://github.com/fx/mcp-arr/commit/fcbfdb81b33b485a66b1c9bf6147f5443ad71f12))
* **library:** add typed file metadata and deletion mutations ([#36](https://github.com/fx/mcp-arr/issues/36)) ([0a9f4a6](https://github.com/fx/mcp-arr/commit/0a9f4a6350a94df7b746783e6e82874587ebb98a))
* **library:** register and verify arr_library_change ([#40](https://github.com/fx/mcp-arr/issues/40)) ([3ea73b7](https://github.com/fx/mcp-arr/commit/3ea73b72f289c8cfa11db2a81a75d0a428a97802))
* **tools:** bound the capability report by default ([#21](https://github.com/fx/mcp-arr/issues/21)) ([e5da230](https://github.com/fx/mcp-arr/commit/e5da2307d8baae44a83b4f7e4ce15e41a579f71e))


### Bug Fixes

* **configuration:** observe a provider field whose value key is absent ([#51](https://github.com/fx/mcp-arr/issues/51)) ([36cd97d](https://github.com/fx/mcp-arr/commit/36cd97d0c2d231db40a8af49bc1f0db405e598ea))
* **library:** anchor calendar entries to the date inside the requested window ([#19](https://github.com/fx/mcp-arr/issues/19)) ([987eb3c](https://github.com/fx/mcp-arr/commit/987eb3c9ee6d168b13cef84d86e62a045f4916a4))
* **tools:** carry the error code and remediation into result summaries ([#18](https://github.com/fx/mcp-arr/issues/18)) ([35cf47b](https://github.com/fx/mcp-arr/commit/35cf47b1a180a2ad9c60c651c48309890123d3ed))
* **tools:** publish a flat object root so hosts stop dropping thirteen tools ([#50](https://github.com/fx/mcp-arr/issues/50)) ([98e7a82](https://github.com/fx/mcp-arr/commit/98e7a82e5ba938c99e04bb58493f54aa68bda75e))
* **tools:** publish the variant argument contract for every tool ([#17](https://github.com/fx/mcp-arr/issues/17)) ([ed03c12](https://github.com/fx/mcp-arr/commit/ed03c12d2e253be39df40385824d7bd2fe136a21))

## [0.1.2](https://github.com/fx/mcp-arr/compare/v0.1.1...v0.1.2) (2026-08-26)


### Bug Fixes

* **server:** report the package version instead of a frozen literal ([805bc15](https://github.com/fx/mcp-arr/commit/805bc15cee808f2876f275ee8db1bacae5e858dd))

## [0.1.1](https://github.com/fx/mcp-arr/compare/v0.1.0...v0.1.1) (2026-08-26)


### Documentation

* **0011:** complete npm publishing and pin the provenance decision ([cb586a5](https://github.com/fx/mcp-arr/commit/cb586a541187bcea2f97bdf6ddc1290f6bd9fa58))
