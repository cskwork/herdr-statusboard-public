# Herdr Prompt Snippets

이 폴더는 [cskwork/herdr-prompt-snippets](https://github.com/cskwork/herdr-prompt-snippets/tree/04f7c3ea60ba138624af8f03d0776a6971a624e6)의 MIT 라이선스 코드를 포함합니다. 상황판과 함께 배포하므로 이 저장소의 루트에서 `./install.sh`를 실행하면 됩니다.

Herdr에서 **Snippets**를 열고 **+ Add**로 문구를 저장하세요. 카드를 누르면 현재 터미널에 문구를 붙여 넣습니다. **Send**를 누르면 Enter까지 입력합니다. **Analyze**는 로컬 프롬프트 기록에서 반복 문구를 모아 선택한 모델에 보냅니다. 로컬 빈도만 사용하려면 모델에서 **Local**을 선택하세요. **Auto**에서 예약을 켤 수 있습니다.

CLI와 저장 형식은 [계약](docs/contract.md)에 설명되어 있습니다. 테스트는 이 폴더에서 `python3 -m unittest discover -s tests`로 실행합니다.

탭 표시줄 코드는 [Herdr desktop의 tabs 모드](https://github.com/herdrdev/herdr-app/tree/a5b0c75000d0c23e2afbc55d096daf085b7a4982/defaults/mods)를 바탕으로 Snippets 버튼과 명령을 추가했습니다. 함께 쓰는 창 아이콘 네 개도 같은 모드에서 가져왔습니다. 이 파일들에는 [Apache License 2.0](mods/tabs-snippets/LICENSE-APACHE)이 적용됩니다.
