-- BookStatus 增加 PRIVATE（skill 拆非公版书）：不进发现页/选书推荐/共鸣书卡，可导入个人卡包
ALTER TYPE "BookStatus" ADD VALUE 'PRIVATE';
