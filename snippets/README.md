# Herdr Prompt Snippets

이 폴더는 [cskwork/herdr-prompt-snippets](https://github.com/cskwork/herdr-prompt-snippets/tree/04f7c3ea60ba138624af8f03d0776a6971a624e6)의 MIT 라이선스 코드를 포함합니다. 상황판과 함께 배포하므로 이 저장소의 루트에서 `./install.sh`를 실행하면 됩니다.

명령 팔레트에서 **Prompt Snippets**를 열고 **+ Add**로 문구를 저장하세요. 탭 표시줄의 버튼은 **공장** 패널을 엽니다(공장 설치가 없으면 패널에 오류만 보입니다). 카드를 누르면 현재 터미널에 문구를 붙여 넣습니다. **Send**를 누르면 Enter까지 입력합니다. **Analyze**는 로컬 프롬프트 기록에서 반복 문구를 모아 선택한 모델에 보냅니다. 로컬 빈도만 사용하려면 모델에서 **Local**을 선택하세요. **Auto**에서 예약을 켤 수 있습니다.

CLI와 저장 형식은 [계약](docs/contract.md)에 설명되어 있습니다. 테스트는 이 폴더에서 `python3 -m unittest discover -s tests`로 실행합니다.

탭 표시줄 코드는 [Herdr desktop의 tabs 모드](https://github.com/herdrdev/herdr-app/tree/a5b0c75000d0c23e2afbc55d096daf085b7a4982/defaults/mods)를 바탕으로 공장 버튼과 Snippets 명령을 추가했습니다. 함께 쓰는 창 아이콘 네 개도 같은 모드에서 가져왔습니다. 이 파일들에는 [Apache License 2.0](mods/tabs-snippets/LICENSE-APACHE)이 적용됩니다.

`factory-inbox`(오른쪽 패널의 **결정** 목록) 코드는 [Herdr Power Tools](https://github.com/stefanoginella/herdr-powertools/tree/f965a2f7d70c8811ca44696e62c6828a15c8466c/packages/issues/mods/issues)의 Issues 패널을 바탕으로 GitHub 읽기를 빼고 공장 결정 목록과 답 보내기를 넣었습니다. 이 코드에는 [Apache License 2.0](mods/factory-inbox/LICENSE-herdr-powertools)이 적용되고, 고지는 [NOTICE](mods/factory-inbox/NOTICE)에 있습니다.

## 공장 설정·결정 패널 0.5.3

Herdr Factory Terminal 1.5.13 이상과 herdr-factory v0.12.0 보드를 함께 사용합니다.
보드 저장소를 `~/projects/herdr-board-slice`에 두고 `npm ci`를 실행하세요.
이 폴더의 `install.sh`로 패널을 설치한 뒤 Herdr에서 `main-snippets` 레이아웃을 선택합니다.
Files 옆 공장 버튼을 누르면 역할마다 모델과 추론 수준을 한 줄에서 선택할 수 있습니다.
등록된 원격 PC를 선택하면 해당 PC의 설정만 변경합니다. 고정 항목을 누르면 이유가 표시됩니다.
공장 → 보드를 누르면 현재 탭 오른쪽에 해당 Mac의 HTML 보드가 열립니다. 같은 탭에서 다시 누르면 열린 보드로 돌아갑니다.
원격 Mac도 그 기기의 Chrome과 로컬 보드를 사용합니다. Windows처럼 뷰어가 없는 공간에서는 이 Mac의 보드를 엽니다. 기기별 작업 목록은 별개입니다.
공장 → 결정 버튼(또는 명령 팔레트의 `공장 결정 열기`)을 누르면 Herdr 기본 앱 안의 `factory-decisions` 패널에서 대기 중인 결정 카드를 확인하고 바로 답변하거나 승인할 수 있습니다.
오른쪽 패널에 `factory-inbox` 블록을 두면 같은 결정을 Issues 패널처럼 종류·처리·프로젝트·컴퓨터별로 묶고 검색해서 볼 수 있습니다. 행을 펼쳐 답을 고르고 보내기 버튼을 눌러야만 답이 전달됩니다.
보드 서버는 `보드 서버` 탭에서 실행됩니다. 이전 이름인 `공장 보드` 탭도 인식합니다. 서버가 응답하지 않으면 새 탭을 열지만, 이미 서버가 실행 중이거나 30초 안에 시작했으면 새 탭을 열지 않고 기다립니다.
